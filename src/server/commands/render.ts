import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router";
import { Streamdown } from "streamdown";
import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { math } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";
import { parseHTML } from "linkedom";
import { COMPONENTS_DOC, REHYPE_PLUGINS } from "@/components/editor/markdown/streamdown-components";
import { classesIn, unmappedClasses } from "@/components/viewer/email-classes";
import inlineEmailHtml from "@/components/viewer/email-inliner";
import {
  PAGE_WRAPPER_STYLE,
  buildTemplateVars,
  composeTemplate,
} from "@/components/viewer/page-template";
import { extractHeadingTitle, parseFrontmatter, pathToTitle } from "@/lib/frontmatter";
import type { PageTemplateDef, PageTemplateMap } from "@/lib/page";
import { PageContextProvider } from "@/lib/page-context";
import type { TreeNode } from "@/lib/types";
import { buildLookupFromTree, resolveWikilinks } from "@/lib/wikilinks";
import type { Config } from "@/server/config";
import { buildFileTree, getFile, loadFilestore, setHiddenPatterns } from "@/server/filestore";
import { buildIgnoreChecker } from "@/server/git-ignore";

interface KumiDocsFile {
  hideFiles?: string[];
  pageTemplates?: PageTemplateMap;
}

interface RenderPageOptions {
  repoPath: string;
  page: string;
}

interface RenderResult {
  html: string;
  warnings: string[];
}

// linkedom treats a bare fragment as a document root, so wrap it in a body
// to get the same body.innerHTML result as the browser DOMParser.
const parseLinkedomDocument = (html: string): Document =>
  parseHTML(`<!doctype html><html><body>${html}</body></html>`).document;

async function readKumiDocsFile(repoPath: string): Promise<KumiDocsFile> {
  const configPath = path.join(repoPath, ".kumidocs.json");
  const file = Bun.file(configPath);
  if (!(await file.exists())) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot parse ${configPath}: ${message}`, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${configPath} must contain a JSON object.`);
  }
  return parsed;
}

function resolvePagePath(
  repoPath: string,
  page: string,
): { absolutePath: string; relativePath: string } {
  const cleaned = page.replaceAll("\\", "/").replace(/^\/+/u, "");
  const parts = cleaned.split("/");
  if (cleaned === "" || parts.some((part) => part === ".." || part === ".")) {
    throw new Error(`Invalid page path: ${page}`);
  }

  const relativePath = cleaned.toLowerCase().endsWith(".md") ? cleaned : `${cleaned}.md`;
  const root = path.resolve(repoPath);
  const absolutePath = path.resolve(root, relativePath);
  if (!absolutePath.startsWith(root + path.sep)) {
    throw new Error(`Page path escapes the repository: ${page}`);
  }
  return { absolutePath, relativePath };
}

function renderMarkdownHtml(
  markdown: string,
  options: { location: string; pagePath: string; tree: TreeNode[] },
): string {
  const streamdown = createElement(
    Streamdown,
    {
      components: COMPONENTS_DOC,
      linkSafety: { enabled: false },
      mode: "static",
      plugins: { cjk, code, math, mermaid },
      rehypePlugins: REHYPE_PLUGINS,
      shikiTheme: ["github-light", "github-dark"],
    },
    markdown,
  );

  const page = createElement(PageContextProvider, {
    children: streamdown,
    editMode: false,
    pagePath: options.pagePath,
    rawContent: markdown,
    tree: options.tree,
  });

  return renderToStaticMarkup(createElement(StaticRouter, { location: options.location }, page));
}

/**
 * Render one markdown page to a standalone HTML document.
 *
 * A page with `page: <template>` frontmatter uses that template, and the
 * result goes through the same inliner as "Copy as HTML". Pages without a
 * template still render, with a warning, so the command is useful for a quick
 * preview of any markdown file.
 */
async function renderPageHtml(options: RenderPageOptions): Promise<RenderResult> {
  const { absolutePath, relativePath } = resolvePagePath(options.repoPath, options.page);
  const warnings: string[] = [];

  const kumiConfig = await readKumiDocsFile(options.repoPath);
  setHiddenPatterns(kumiConfig.hideFiles);

  const ignore = await buildIgnoreChecker(options.repoPath);
  await loadFilestore({ repoPath: options.repoPath }, ignore, { quiet: true });

  const cached = getFile(relativePath);
  let raw = cached;
  if (raw === undefined || raw === "") {
    const file = Bun.file(absolutePath);
    if (!(await file.exists())) {
      throw new Error(`Page not found: ${relativePath}`);
    }
    raw = await file.text();
  }

  const { content, data: meta } = parseFrontmatter(raw);
  const tree = buildFileTree();
  const markdown = resolveWikilinks(content, buildLookupFromTree(tree));
  const title = extractHeadingTitle(content) ?? pathToTitle(relativePath);
  const location = `/p/${relativePath.replace(/\.md$/u, "")}`;
  const contentHtml = renderMarkdownHtml(markdown, { location, pagePath: relativePath, tree });

  const templateName = (meta.page ?? "").trim();
  let template: PageTemplateDef | undefined;
  if (templateName === "") {
    warnings.push(
      `${relativePath} has no "page" frontmatter. Rendered plain markdown; add "page: <name>" for a styled page.`,
    );
  } else {
    const templates = kumiConfig.pageTemplates ?? {};
    template = templates[templateName];
    if (template === undefined) {
      const available = Object.keys(templates).toSorted().join(", ") || "none";
      throw new Error(
        `Page template "${templateName}" is not defined in .kumidocs.json. Available: ${available}`,
      );
    }
  }

  const vars = buildTemplateVars(title, meta.pageVars);
  const composed =
    template === undefined
      ? contentHtml
      : composeTemplate(template, contentHtml, vars, parseLinkedomDocument);

  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const wrapper = document.createElement("div");
  wrapper.setAttribute("style", PAGE_WRAPPER_STYLE);
  wrapper.innerHTML = composed;
  const unmapped = unmappedClasses(classesIn(wrapper));
  if (unmapped.length > 0) {
    warnings.push(
      `Page uses classes with no inline email style: ${unmapped.join(", ")}. Add them as app source classes so Tailwind compiles them, or remove them from the template.`,
    );
  }
  const html = inlineEmailHtml(wrapper, title);

  return { html, warnings };
}

async function runRender(config: Config, page: string, out: string | undefined): Promise<void> {
  const result = await renderPageHtml({ page, repoPath: config.repoPath });
  for (const warning of result.warnings) {
    console.error(`kumidocs: ${warning}`);
  }

  if (out === undefined) {
    await Bun.write(Bun.stdout, `${result.html}\n`);
    return;
  }

  const outPath = path.resolve(out);
  await mkdir(path.dirname(outPath), { recursive: true });
  await Bun.write(outPath, result.html);
  console.error(`kumidocs: wrote ${outPath}`);
}

export { renderPageHtml, runRender };
export type { RenderPageOptions, RenderResult };
