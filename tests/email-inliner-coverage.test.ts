import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { hasInlineStyle, nonInlineableReason } from "@/components/viewer/email-classes";
import { renderPageHtml } from "@/server/commands/render";

const PAGE_TEMPLATE = `{
  "pageTemplates": {
    "letter": {
      "template": "<div class=\\"w-1/2 rounded-md p-4 p-2\\">{{content}}</div>"
    }
  }
}`;

const PAGE_MARKDOWN = `---
page: letter
---
# Hello

A [link](https://example.com) and an image:

![alt](https://example.com/x.png)

> Quoted text.

| a | b |
| - | - |
| 1 | 2 |

- one
- two

\`\`\`ts
const a = 1;
\`\`\`
`;

let repoPath: string | undefined;

async function createRepo(config: string, page: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "kumidocs-email-"));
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

function classTokens(html: string): string[] {
  const tokens = new Set<string>();
  for (const match of html.matchAll(/class="([^"]*)"/gu)) {
    for (const token of (match[1] ?? "").split(/\s+/u)) {
      if (token.length > 0) {
        tokens.add(token);
      }
    }
  }
  return [...tokens].toSorted();
}

describe("rendered page coverage", () => {
  it("maps or names every class the renderer emits", async () => {
    const dir = await createRepo(PAGE_TEMPLATE, PAGE_MARKDOWN);
    const result = await renderPageHtml({ page: "docs/hello.md", repoPath: dir });
    const tokens = classTokens(result.html);

    const unmapped = tokens.filter((token) => !hasInlineStyle(token));
    const unexplained = unmapped.filter((token) => nonInlineableReason(token) === undefined);

    expect(tokens.length).toBeGreaterThan(40);
    expect(unexplained).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("stays quiet about the classes remark-gfm adds to a task list", async () => {
    const dir = await createRepo(PAGE_TEMPLATE, "---\npage: letter\n---\n\n- [ ] open\n- [x] done\n");
    const result = await renderPageHtml({ page: "docs/hello.md", repoPath: dir });

    expect(result.html).toContain("contains-task-list");
    expect(nonInlineableReason("contains-task-list")).toBe("no rule in the stylesheet");
    expect(result.warnings).toEqual([]);
  });

  it("applies the template width, radius and cascade to the export", async () => {
    const dir = await createRepo(PAGE_TEMPLATE, PAGE_MARKDOWN);
    const result = await renderPageHtml({ page: "docs/hello.md", repoPath: dir });

    expect(result.html).toContain("width:50%");
    expect(result.html).toContain("border-radius:8px");
    expect(result.html).toContain("padding:1rem");
  });
});
