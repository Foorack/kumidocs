// oxlint-disable unicorn/no-process-exit
/**
 * Production build script.
 *
 * Bundles src/index.ts (and the frontend it imports via src/index.html) into
 * dist/ using Bun's native bundler with the bun-plugin-tailwind Tailwind CSS
 * plugin so that @apply / @theme / etc. are processed correctly.
 *
 * Outputs:
 *   dist/index.js: server entrypoint (the npm bin), with shebang added
 *   dist/public/index.html: HTML shell
 *   dist/public/chunk-[h].js: bundled React app
 *   dist/public/chunk-[h].css: processed Tailwind CSS
 *   dist/public/logo-[h].png: favicon
 *
 * Usage:  bun scripts/build.ts
 */

import tailwindPlugin from "bun-plugin-tailwind";
import { chmod, cp, mkdir, readdir, rm } from "node:fs/promises";
import { pdfAssetDir } from "../src/lib/pdf-assets";

const join = (...segments: string[]): string => segments.join("/");

const root = join(import.meta.dir, "..");
const distDir = join(root, "dist");
const publicDir = join(distDir, "public");

// oxlint-disable-next-line typescript/no-unsafe-assignment
const pkg: { version: string } = JSON.parse(await Bun.file(join(root, "package.json")).text());
const appVersion = pkg.version;

// Bun inlines every font a stylesheet names. KaTeX names 60, which would add
// 1.4 MB to the first page load, so its fonts stay separate files and the
// browser fetches the few a formula uses. The directory carries the version
// because the server lets clients cache these files for good.
const katexDir = join(root, "node_modules/katex");
// oxlint-disable-next-line typescript/no-unsafe-assignment
const katexPkg: { version: string } = JSON.parse(
  await Bun.file(join(katexDir, "package.json")).text(),
);
const katexFontDir = `katex.${katexPkg.version}`;
const katexFontPlugin: Bun.BunPlugin = {
  name: "katex-fonts",
  setup(build) {
    build.onResolve({ filter: /KaTeX_[^/]+\.(?:woff2?|ttf)$/u }, ({ path }) => ({
      external: true,
      path: `/${katexFontDir}/${path.slice(path.lastIndexOf("/") + 1)}`,
    }));
  },
};

const t0 = performance.now();
console.log(`Building KumiDocs v${appVersion}...`);

// Always start from a clean slate so stale hashed files don't accumulate.
await rm(distDir, { force: true, recursive: true });

// Step 1: Frontend (browser)
// Build the React app from index.html into dist/public/.  The server bundle
// then serves these files from disk via import.meta.dir, which is CWD-independent.
console.log("  [1/2] Frontend...");
const frontendResult = await Bun.build({
  define: {
    __VERSION__: JSON.stringify(appVersion),
    // Without this the bundle ships React's development build, including
    // StrictMode's double-invoked effects.
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  entrypoints: [join(root, "src/index.html")],
  minify: true,
  outdir: publicDir,
  plugins: [tailwindPlugin, katexFontPlugin],
  // Emit dynamic import() targets as separate chunks. Without this every
  // Shiki language grammar and Mermaid diagram type is inlined into the
  // entry chunk, which made it about 16 MB.
  splitting: true,
});

for (const log of frontendResult.logs) {
  if (log.level === "error") {
    console.error(log.message);
  } else if (log.level === "warning") {
    console.warn(log.message);
  }
}
if (!frontendResult.success) {
  process.exit(1);
}

// pdf.js parses in a worker and fetches its other parts — CMaps, standard
// fonts, the JPX/JBIG2/ICC decoders — as separate files rather than as part of
// the bundle, so they are copied in beside the rest. The directory carries the
// pdf.js version, so it can be cached for good and a newer pdf.js cannot be
// paired with older parts.
// oxlint-disable-next-line typescript/no-unsafe-assignment
const pdfjsPkg: { version: string } = JSON.parse(
  await Bun.file(join(root, "node_modules/pdfjs-dist/package.json")).text(),
);
const pdfSource = join(root, "node_modules/pdfjs-dist");
const pdfTarget = join(publicDir, pdfAssetDir(pdfjsPkg.version));
await mkdir(pdfTarget, { recursive: true });
await Bun.write(
  join(pdfTarget, "pdf.worker.mjs"),
  Bun.file(join(pdfSource, "build/pdf.worker.min.mjs")),
);
for (const name of ["cmaps", "standard_fonts", "wasm", "iccs"]) {
  await cp(join(pdfSource, name), join(pdfTarget, name), { recursive: true });
}

// Only WOFF2: every browser the app supports picks it over the WOFF and TTF
// copies the stylesheet lists as fallbacks.
for (const name of await readdir(join(katexDir, "dist/fonts"))) {
  if (name.endsWith(".woff2")) {
    await Bun.write(join(publicDir, katexFontDir, name), Bun.file(join(katexDir, "dist/fonts", name)));
  }
}

// Precompress scripts and styles, here and in the pdf.js directory. The server
// sends the .gz copy to clients that accept gzip, which is about a third of the
// size.
async function precompress(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      await precompress(file);
    } else if (
      entry.name.endsWith(".js") ||
      entry.name.endsWith(".css") ||
      entry.name.endsWith(".mjs")
    ) {
      await Bun.write(`${file}.gz`, Bun.gzipSync(await Bun.file(file).bytes(), { level: 9 }));
    }
  }
}
await precompress(publicDir);

// Step 2: Icon packs, one file per pack for /api/icons/:pack. Clients load a
// pack only when a diagram needs it.
console.log("  [2/3] Icon packs…");
const iconPacks = ["devicon", "flag", "fluent-color", "glyphs-poly", "logos"];
for (const name of iconPacks) {
  const src = join(root, "node_modules", "@iconify-json", name, "icons.json");
  await Bun.write(join(publicDir, "icon-packs", `${name}.json`), Bun.file(src));
}

// Favicon
await Bun.write(join(publicDir, "icon.png"), Bun.file(join(root, "src/icon.png")));

// Emoji data, one "<emoji>;<svg>" line each. Served whole (gzipped) by
// /api/emojis for the picker, and one emoji at a time by /api/emoji/:key.
await Bun.write(
  join(publicDir, "emojis.txt"),
  Bun.file(join(root, "src/components/ui/emoji/emojis.txt")),
);

// Step 3: Server (bun target)
console.log("  [3/3] Server…");
const result = await Bun.build({
  define: {
    __VERSION__: JSON.stringify(appVersion),
  },
  entrypoints: [join(root, "src/index.ts")],
  minify: true,
  outdir: distDir,
  // Keep CLI-only code out of the server entry. The render command pulls in
  // React and Streamdown, which every server start would otherwise carry.
  splitting: true,
  target: "bun",
});

for (const log of result.logs) {
  if (log.level === "error") {
    console.error(log.message);
  } else if (log.level === "warning") {
    console.warn(log.message);
  }
}

if (!result.success) {
  process.exit(1);
}

// Bun doesn't add a shebang to bundled output.  Add one so the bin can be
// executed directly (e.g. after npm/bunx installs it outside node_modules).
const binPath = join(distDir, "index.js");
const source = await Bun.file(binPath).text();
await Bun.write(binPath, `#!/usr/bin/env bun\n${source}`);
await chmod(binPath, 0o755);

const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
console.log(`Done in ${elapsed}s`);
