import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderPageHtml } from "@/server/commands/render";

let repoPath: string | undefined;

async function createRepo(config: string, page: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "kumidocs-render-"));
  repoPath = dir;
  await mkdir(path.join(dir, "docs"), { recursive: true });
  await writeFile(path.join(dir, ".kumidocs.json"), config);
  await writeFile(path.join(dir, "docs", "hello.md"), page);
  return dir;
}

afterEach(async () => {
  if (repoPath !== undefined) {
    await rm(repoPath, { force: true, recursive: true });
    repoPath = undefined;
  }
});

const PAGE_TEMPLATE = `{
  "pageTemplates": {
    "letter": {
      "template": "<div class=\\"bg-blue-50\\"><h1>{{title}}</h1><p>To: {{to}}</p>{{content}}</div>"
    }
  }
}`;

const PAGE_MARKDOWN = `---
page: letter
page-var-to: Team
---
# Hello

Dear reader, this is **bold** and  two spaces. 😀

\`\`\`ts
const a = 1;
const b = 2;
\`\`\`
`;

describe("render page", () => {
  it("renders markdown through the page template and inliner", async () => {
    const dir = await createRepo(PAGE_TEMPLATE, PAGE_MARKDOWN);
    const result = await renderPageHtml({ page: "docs/hello.md", repoPath: dir });

    expect(result.warnings).toEqual([]);
    expect(result.html).toContain("<!DOCTYPE html>");
    expect(result.html).toContain(">Hello</h1>");
    expect(result.html).toContain("To: Team");
    expect(result.html).toContain("bold");
    expect(result.html).toContain("😀");
    expect(result.html).toContain("background-color:#eff6ff");
    expect(result.html).not.toContain("{{content}}");
    expect(result.html).not.toContain("/api/emoji/");
    expect(result.html).not.toContain('rel="preload"');
    expect(result.html).toContain("const a = 1;");
  });

  it("keeps meaningful whitespace in code blocks", async () => {
    const dir = await createRepo(PAGE_TEMPLATE, PAGE_MARKDOWN);
    const result = await renderPageHtml({ page: "docs/hello.md", repoPath: dir });

    expect(result.html).toContain("  two spaces");
    expect(result.html).toMatch(/const a = 1;[\s\S]*const b = 2;/u);
  });

  it("warns when a page has no template", async () => {
    const dir = await createRepo(PAGE_TEMPLATE, "# Plain\n\nBody\n");
    const result = await renderPageHtml({ page: "docs/hello.md", repoPath: dir });

    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('no "page" frontmatter');
    expect(result.html).toContain(">Plain</h1>");
  });

  it("warns when a template class has no inline email style", async () => {
    const config = `{
      "pageTemplates": {
        "letter": {
          "template": "<div class=\\"bg-fuchsia-300\\">{{content}}</div>"
        }
      }
    }`;
    const dir = await createRepo(config, "---\npage: letter\n---\n# Hello\n");
    const result = await renderPageHtml({ page: "docs/hello.md", repoPath: dir });

    expect(result.warnings.some((warning) => warning.includes("bg-fuchsia-300"))).toBe(true);
  });

  it("fails when the named template is missing", async () => {
    const dir = await createRepo(PAGE_TEMPLATE, "---\npage: missing\n---\n# Hello\n");
    await expect(renderPageHtml({ page: "docs/hello.md", repoPath: dir })).rejects.toThrow(
      'Page template "missing" is not defined',
    );
  });

  it("rejects a path that escapes the repository", async () => {
    const dir = await createRepo(PAGE_TEMPLATE, PAGE_MARKDOWN);
    await expect(renderPageHtml({ page: "../secret", repoPath: dir })).rejects.toThrow(
      "Invalid page path",
    );
  });
});
