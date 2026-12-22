/**
 * Builds the content repo the e2e server runs against. Every run starts
 * from the same files and the same commit, so specs can rely on exact
 * titles, paths and history.
 *
 * Specs must not modify these files. Tests that create, edit or delete
 * pages work on their own uniquely named pages.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { EDITOR, instances, SECOND_EDITOR } from "./env";
import type { Instance } from "./env";
import PIXEL_PNG from "./images";

const PERMISSIONS = {
  editors: [EDITOR, SECOND_EDITOR],
  instanceName: "E2E Docs",
  sidebarDefaultDepth: 1,
};

/**
 * A small multi-page PDF, assembled here so the fixture carries a document
 * pdf.js can really parse rather than a base64 blob somebody has to trust.
 * The xref table records byte offsets, so the objects are measured as they are
 * written instead of being typed out.
 */
function buildPdf(pages: string[]): Buffer {
  const count = pages.length;
  const fontId = 3 + 2 * count;
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages
      .map((_, index) => `${3 + index} 0 R`)
      .join(" ")}] /Count ${count} >>`,
  ];
  for (let index = 0; index < count; index += 1) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${3 + count + index} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`,
    );
  }
  for (const text of pages) {
    const stream = `BT /F1 24 Tf 72 760 Td (${text}) Tj ET`;
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

const FILES: Record<string, string | Buffer> = {
  "README.md": `---
emoji: 🏠
---

# Welcome to E2E Docs

This is the home page of the fixture repo.

See the [[guide]] for setup steps, or the [[notes]] page.
`,
  "architecture.mermaid": "architecture-beta\n  service web(devicon:nginx)[Web Server]\n",
  "data.csv": "name,count\napples,3\npears,5\n",
  "deck.md": `---
slides: true
paginate: true
---

# First Slide

Opening words.

---

# Second Slide

Middle part.

---

# Third Slide

The end.
`,
  "diagram.kumidraw": `# kumidraw v:1 grid:10

box (40, 40) (200, 80) #3498db "Client"
box (360, 40) (200, 80) #2ecc71 :nginx "Server"
`,
  // Long enough that the first page leaves the keep margin when the last one
  // is on screen, which is what the viewer's release path is tested against.
  "files/long.pdf": buildPdf(Array.from({ length: 20 }, (_, index) => `Page ${String(index + 1)}`)),
  "files/report.pdf": buildPdf(["KumiDocs fixture", "Page two of the fixture"]),
  "flow.mermaid": "graph LR\n  A[Start] --> B[Finish]\n",
  "guide.md": `---
emoji: 📘
---

# Guide

The guide section has child pages.
`,
  "guide/advanced.md": `# Advanced Topics

Only for experienced users. Back to the [[guide]].
`,
  "guide/setup.md": `# Setup

## Install

Run the installer.

## Configure

Edit the config file and set the \`cache_dir\` option.
`,
  "images/logo.png": PIXEL_PNG,
  "mail/welcome.eml": [
    "From: Alice <alice@example.com>",
    "To: Bob <bob@example.com>",
    "Subject: Welcome to the fixture",
    "Date: Thu, 1 Jan 2026 09:00:00 +0000",
    'Content-Type: multipart/mixed; boundary="MIX"',
    "",
    "--MIX",
    'Content-Type: multipart/alternative; boundary="ALT"',
    "",
    "--ALT",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Hello from the fixture mail.",
    "--ALT",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p>Hello from the <b>fixture</b> mail.</p>",
    "--ALT--",
    "",
    "--MIX",
    "Content-Type: application/pdf",
    'Content-Disposition: attachment; filename="invoice.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    "JVBERi0xLjQK",
    "--MIX--",
    "",
  ].join("\r\n"),
  "math.md": "# Formula Page\n\n$$\n\\frac{x^2}{y}\n$$\n",
  "notes.md": `# Notes

A page with rich content.

| Name  | Role   |
| ----- | ------ |
| Alice | Admin  |
| Bob   | Viewer |

\`\`\`ts
const answer: number = 42;
\`\`\`

- [x] Done item
- [ ] Open item

The word pineapple only appears on this page.

![Logo](images/logo.png)
`,
  "script.ts": 'export const greeting = "hello from script";\n',
};

interface FixtureExtras {
  /** Extra files written only into this instance's repo. */
  files?: Record<string, string>;
  /** Merged over the base .kumidocs.json contents. */
  permissions?: Record<string, unknown>;
}

const EXTRAS: Partial<Record<string, FixtureExtras>> = {
  hiddenFiles: {
    files: {
      "hidden-page.md": "# Hidden Page\n\nThe word sasquatch appears only on this page.\n",
    },
    // Keep the file out of the tree and the search index, but still on disk.
    permissions: { hideFiles: ["hidden-page.md"] },
  },
  rateLimited: {
    // The burst test uses a fresh user per attempt so a retry starts with an
    // empty bucket. An empty editors list makes any of those users an editor.
    permissions: { editors: [] },
  },
};

const GIT_ENV = {
  GIT_AUTHOR_DATE: "2026-01-01T12:00:00Z",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_COMMITTER_DATE: "2026-01-01T12:00:00Z",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture",
};

async function git(cwd: string, ...args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: { ...Bun.env, ...GIT_ENV },
    stderr: "pipe",
    stdout: "pipe",
  });
  if ((await proc.exited) !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  }
}

/** Wipe and recreate one instance's fixture: a bare remote plus a clone with all files committed. */
async function buildFixture(target: Instance = instances.main): Promise<void> {
  const extras = EXTRAS[target.name] ?? {};
  const files: Record<string, string | Buffer> = {
    ...FILES,
    ...extras.files,
    ".kumidocs.json": `${JSON.stringify(
      { ...PERMISSIONS, ...extras.permissions },
      undefined,
      2,
    )}\n`,
  };

  await rm(target.fixtureDir, { force: true, recursive: true });
  await mkdir(target.repoDir, { recursive: true });

  await git(
    target.fixtureDir,
    "init",
    "--quiet",
    "--bare",
    "--initial-branch=main",
    target.remoteDir,
  );
  await git(target.repoDir, "init", "--quiet", "--initial-branch=main");

  await Promise.all(
    Object.entries(files).map(async ([rel, content]) => {
      const abs = path.join(target.repoDir, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content);
    }),
  );

  await git(target.repoDir, "add", "--all");
  await git(target.repoDir, "commit", "--quiet", "--message", "Initial fixture content");
  await git(target.repoDir, "remote", "add", "origin", target.remoteDir);
  await git(target.repoDir, "push", "--quiet", "--set-upstream", "origin", "main");
}

export default buildFixture;
