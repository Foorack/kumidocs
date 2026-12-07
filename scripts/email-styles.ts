/**
 * Generate the class-to-style map the email inliner uses.
 *
 * A mail client has no stylesheet, so every declaration has to travel on the
 * element itself. The map that does that used to be written by hand, which
 * meant every utility the markdown renderer emitted and nobody remembered to
 * add went out as plain text. This builds the map from the same Tailwind
 * stylesheet the app ships, so a class that exists in the app exists here.
 *
 * Run `bun scripts/email-styles.ts` after adding or changing a class that can
 * appear in an exported page. `--check` writes nothing and fails when the
 * committed map is stale, which is what CI runs.
 */

import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Glob } from "bun";
import { format } from "oxfmt";
import { compile } from "tailwindcss";

const root = path.join(import.meta.dir, "..");
const OUT_FILE = path.join(root, "src/components/viewer/email-styles.generated.ts");
const STYLES_DIR = path.join(root, "styles");
const SCAN_DIRS = ["src"];
const CHECK = process.argv.includes("--check");

/**
 * The sources Tailwind scans for the app are the sources that matter here.
 * `globals.css` already lists the extra ones with `@source`, and streamdown
 * lives behind that line, so its classes only arrive if this follows it.
 */
async function declaredSources(): Promise<string[]> {
  const css = await readFile(path.join(STYLES_DIR, "globals.css"), "utf8");
  return [...css.matchAll(/@source\s+"([^"]+)"/gu)].map((match) => match[1] ?? "");
}

/**
 * Page templates live in the content repo, so Tailwind never sees the classes
 * their authors write. The old hand-written map promised these callout-box
 * utilities; keep them in the generated map so existing templates do not lose
 * their styling.
 */
const TEMPLATE_CANDIDATES = [
  "bg-amber-50",
  "bg-blue-50",
  "bg-green-50",
  "bg-purple-50",
  "bg-red-50",
  "border-amber-500",
  "border-blue-500",
  "border-green-500",
  "border-purple-500",
  "border-red-500",
  "font-bold",
  "list-disc",
  "list-inside",
  "py-1",
  "text-amber-800",
  "text-blue-800",
  "text-green-800",
  "text-purple-800",
  "text-red-800",
];

/** Scan the app for class-like tokens. Unknown ones cost nothing: Tailwind drops them. */
async function collectCandidates(): Promise<string[]> {
  const tokens = new Set<string>();
  const readTokens = async (file: string): Promise<void> => {
    // The output lives under `src`, so a naive scan reads it as input. That
    // would make the map feed on itself and keep a class alive after its only
    // real use is gone.
    if (path.resolve(file) === OUT_FILE) {
      return;
    }
    if (!/\.(?:ts|tsx|js|jsx|mjs)$/u.test(file)) {
      return;
    }
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(/[A-Za-z0-9_\-./[\]]+/gu)) {
      tokens.add(match[0]);
    }
  };
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        await readTokens(full);
      }
    }
  };
  for (const dir of SCAN_DIRS) {
    await walk(path.join(root, dir));
  }
  for (const declared of await declaredSources()) {
    if (/[*?{[]/u.test(declared)) {
      for await (const file of new Glob(declared).scan({ absolute: true, cwd: STYLES_DIR })) {
        await readTokens(file);
      }
    } else {
      await readTokens(path.resolve(STYLES_DIR, declared));
    }
  }
  // Variants carry a colon, and a colon cannot be inlined: `hover:x` and
  // `[&>p]:inline` only mean something to a stylesheet. Opacity modifiers
  // (`bg-sidebar/80`) need color-mix, which mail clients do not implement.
  return [...tokens].filter((token) => !token.includes(":") && !token.includes("/")).toSorted();
}

/** Resolve a bare package import to a file on disk without trusting `exports`. */
async function resolvePackageFile(id: string, fromDir: string, kinds: string[]): Promise<string> {
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, "node_modules", id);
    const info = await stat(candidate).catch(() => undefined);
    if (info?.isDirectory()) {
      const pkg = JSON.parse(await readFile(path.join(candidate, "package.json"), "utf8")) as {
        exports?: Record<string, unknown>;
        style?: string;
        main?: string;
      };
      const dot = pkg.exports?.["."];
      let entry: string | undefined;
      if (typeof dot === "string") {
        entry = dot;
      } else if (typeof dot === "object" && dot !== null) {
        const map = dot as Record<string, string>;
        entry = kinds.map((kind) => map[kind]).find((value) => value !== undefined);
      }
      const rel = entry ?? pkg.style ?? pkg.main;
      if (rel === undefined) {
        throw new Error(`${id} in ${candidate} has no usable entry point`);
      }
      return path.join(candidate, rel);
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`Cannot find ${id} from ${fromDir}`);
    }
    dir = parent;
  }
}

async function compileStylesheet(candidates: string[]): Promise<string> {
  const css = await readFile(path.join(root, "styles/globals.css"), "utf8");
  const compiler = await compile(css, {
    base: path.join(root, "styles"),
    async loadStylesheet(id: string, baseDir: string) {
      const file = id.startsWith(".") ? path.resolve(baseDir, id) : await resolvePackageFile(id, baseDir, ["style"]);
      return { path: file, base: path.dirname(file), content: await readFile(file, "utf8") };
    },
    async loadModule(id: string, baseDir: string) {
      const file = await resolvePackageFile(id, baseDir, ["import", "require", "module", "default"]);
      const mod = (await import(file)) as { default?: unknown };
      // A CommonJS plugin arrives as a namespace whose default is the callable.
      return { module: mod.default ?? mod, base: path.dirname(file), path: file };
    },
  });
  return compiler.build(candidates);
}

interface Node {
  /** `rule` holds declarations, `at` holds children or declarations. */
  kind: "rule" | "at";
  prelude: string;
  decls: string;
  children: Node[];
}

/** Parse CSS into rules, keeping nesting so `@layer` and `@media` can be told apart. */
function parseNodes(src: string): Node[] {
  const nodes: Node[] = [];
  let prelude = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "{") {
      let depth = 1;
      let j = i + 1;
      let body = "";
      while (j < src.length) {
        const inner = src[j];
        if (inner === "{") {
          depth += 1;
        } else if (inner === "}") {
          depth -= 1;
          if (depth === 0) {
            break;
          }
        }
        body += inner;
        j += 1;
      }
      const head = prelude.trim();
      prelude = "";
      const nested = body.includes("{");
      const node: Node = {
        kind: head.startsWith("@") ? "at" : "rule",
        children: nested ? parseNodes(body) : [],
        decls: nested ? "" : body,
        prelude: head,
      };
      nodes.push(node);
      i = j + 1;
      continue;
    }
    if (ch === "}" || ch === ";") {
      prelude = "";
      i += 1;
      continue;
    }
    prelude += ch;
    i += 1;
  }
  return nodes;
}

/** A selector that applies in the light theme, which is the one an email uses. */
function isLightSelector(selector: string): boolean {
  return selector
    .split(",")
    .every((part) => [":root", ":host", ".light"].includes(part.trim()));
}

/** Every custom property from the light theme, in source order so later wins. */
function collectVariables(nodes: Node[], vars: Map<string, string>): void {
  for (const node of nodes) {
    if (node.kind === "at") {
      // `@property --tw-border-style { initial-value: solid }` is where a
      // utility such as `border-l-4` finds its style, so it counts as a value.
      const registered = /^@property\s+(--[\w-]+)/u.exec(node.prelude);
      if (registered?.[1] !== undefined) {
        const name = registered[1];
        for (const [key, value] of parseDeclarations(node.decls)) {
          if (key === "initial-value" && !vars.has(name)) {
            vars.set(name, value);
          }
        }
        continue;
      }
      collectVariables(node.children, vars);
      continue;
    }
    if (!isLightSelector(node.prelude)) {
      continue;
    }
    for (const [name, value] of parseDeclarations(node.decls)) {
      if (name.startsWith("--")) {
        vars.set(name, value);
      }
    }
  }
}

function parseDeclarations(decls: string): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  let depth = 0;
  let current = "";
  for (const ch of decls) {
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    }
    if (ch === ";" && depth === 0) {
      pushDeclaration(result, current);
      current = "";
      continue;
    }
    current += ch;
  }
  pushDeclaration(result, current);
  return result;
}

function pushDeclaration(into: Array<[string, string]>, text: string): void {
  const colon = text.indexOf(":");
  if (colon === -1) {
    return;
  }
  const name = text.slice(0, colon).trim();
  const value = text.slice(colon + 1).trim();
  if (name.length > 0 && value.length > 0) {
    into.push([name, value]);
  }
}

/** Substitute var() references until none are left, or give up. */
function substituteVariables(value: string, vars: Map<string, string>): string | undefined {
  let current = value;
  for (let pass = 0; pass < 10; pass += 1) {
    const match = /var\(\s*(--[\w-]+)\s*(?:,\s*([^)]*))?\)/u.exec(current);
    if (match === null) {
      return current.includes("var(") ? undefined : current;
    }
    const [whole, name, fallback] = match;
    const replacement = name === undefined ? undefined : vars.get(name);
    if (replacement === undefined && fallback === undefined) {
      return undefined;
    }
    const inserted = (replacement ?? fallback ?? "").trim();
    const end = (match.index ?? 0) + whole.length;
    // CSS puts a token boundary between substituted values. Without it,
    // adjacent var() calls merge: `.15s` followed by `ease` becomes `.15sease`.
    const spacer = /^[A-Za-z0-9.#%-]/u.test(current[end] ?? "") ? " " : "";
    current = `${current.slice(0, match.index ?? 0)}${inserted}${spacer}${current.slice(end)}`;
  }
  return undefined;
}

/** Evaluate calc() over numbers with a single unit, which is all Tailwind emits. */
function evaluateCalc(value: string): string | undefined {
  const inner = value.startsWith("calc(") && value.endsWith(")") ? value.slice(5, -1) : undefined;
  if (inner === undefined) {
    return value.includes("(") ? undefined : value;
  }
  const tokens = inner.match(/-?\d*\.?\d+(?:[a-z%]+)?|[*/+()-]/gu);
  if (tokens === null) {
    return undefined;
  }
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const parseAtom = (): { n: number; unit: string } | undefined => {
    const token = peek();
    if (token === undefined) {
      return undefined;
    }
    if (token === "(") {
      pos += 1;
      const inner2 = parseSum();
      if (peek() === ")") {
        pos += 1;
      }
      return inner2;
    }
    if (token === "-") {
      pos += 1;
      const atom = parseAtom();
      return atom === undefined ? undefined : { n: -atom.n, unit: atom.unit };
    }
    const number = /^(-?\d*\.?\d+)([a-z%]*)$/u.exec(token);
    if (number === null) {
      return undefined;
    }
    pos += 1;
    return { n: Number(number[1]), unit: number[2] ?? "" };
  };
  const parseProduct = (): { n: number; unit: string } | undefined => {
    let left = parseAtom();
    while (left !== undefined && (peek() === "*" || peek() === "/")) {
      const op = peek();
      pos += 1;
      const right = parseAtom();
      if (right === undefined) {
        return undefined;
      }
      if (op === "*") {
        left = { n: left.n * right.n, unit: left.unit.length > 0 ? left.unit : right.unit };
      } else {
        if (right.n === 0) {
          return undefined;
        }
        left = { n: left.n / right.n, unit: left.unit };
      }
    }
    return left;
  };
  const parseSum = (): { n: number; unit: string } | undefined => {
    let left = parseProduct();
    while (left !== undefined && (peek() === "+" || peek() === "-")) {
      const op = peek();
      pos += 1;
      const right = parseProduct();
      if (right === undefined || right.unit !== left.unit) {
        return undefined;
      }
      left = { n: op === "+" ? left.n + right.n : left.n - right.n, unit: left.unit };
    }
    return left;
  };
  const result = parseSum();
  if (result === undefined || pos !== tokens.length) {
    return undefined;
  }
  const rounded = Number(result.n.toFixed(5));
  return `${String(rounded)}${result.unit}`;
}

/** oklch to sRGB hex. Mail clients do not parse oklch. */
function oklchToHex(args: string): string | undefined {
  const parts = args.trim().split(/\s+/u);
  if (parts.length < 3) {
    return undefined;
  }
  const lightness = parts[0]?.endsWith("%") === true ? Number(parts[0].slice(0, -1)) / 100 : Number(parts[0]);
  const chroma = Number(parts[1]);
  const hueText = parts[2] ?? "";
  const hue = Number(hueText.endsWith("deg") ? hueText.slice(0, -3) : hueText);
  const alphaText = parts[3]?.startsWith("/") === true ? parts[4] : undefined;
  if (!Number.isFinite(lightness) || !Number.isFinite(chroma) || !Number.isFinite(hue)) {
    return undefined;
  }
  const alpha = alphaText === undefined ? 1 : Number(alphaText);
  const radians = (hue * Math.PI) / 180;
  const a = chroma * Math.cos(radians);
  const b = chroma * Math.sin(radians);

  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;

  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const channels = linear.map((channel) => {
    const clamped = Math.min(1, Math.max(0, channel));
    const encoded = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
    return Math.round(Math.min(1, Math.max(0, encoded)) * 255);
  });
  const [r, g, bl] = channels;
  if (r === undefined || g === undefined || bl === undefined) {
    return undefined;
  }
  const hex = `#${[r, g, bl].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
  if (alpha >= 1) {
    return hex;
  }
  return `rgba(${String(r)}, ${String(g)}, ${String(bl)}, ${String(alpha)})`;
}

function convertColors(value: string): string | undefined {
  const match = /oklch\(([^()]*)\)/u.exec(value);
  if (match === null) {
    return /(?:color-mix|oklab|lab|hwb|lch)\(/u.test(value) ? undefined : value;
  }
  const hex = oklchToHex(match[1] ?? "");
  if (hex === undefined) {
    return undefined;
  }
  return value.replace(match[0], hex);
}

/**
 * Logical properties are not understood by Outlook. Split them into the two
 * physical properties that mean the same thing in a left-to-right document.
 */
function expandLogicalProperty(name: string, value: string): Array<[string, string]> {
  const sides: Record<string, [string, string]> = {
    "margin-block": ["margin-top", "margin-bottom"],
    "margin-inline": ["margin-left", "margin-right"],
    "padding-block": ["padding-top", "padding-bottom"],
    "padding-inline": ["padding-left", "padding-right"],
  };
  const pair = sides[name];
  if (pair === undefined) {
    return [[name, value]];
  }
  const parts = value.split(/\s+/u).filter((part) => part.length > 0);
  if (parts.length === 1) {
    return [
      [pair[0], parts[0] ?? ""],
      [pair[1], parts[0] ?? ""],
    ];
  }
  if (parts.length === 2) {
    return [
      [pair[0], parts[0] ?? ""],
      [pair[1], parts[1] ?? ""],
    ];
  }
  return [];
}

function resolveDeclarations(decls: string, vars: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [name, rawValue] of parseDeclarations(decls)) {
    if (name.startsWith("--")) {
      continue;
    }
    const substituted = substituteVariables(rawValue, vars);
    if (substituted === undefined) {
      continue;
    }
    const calcMatch = /calc\([^()]*\)/u.exec(substituted);
    const evaluated =
      calcMatch === null ? substituted : substituted.replace(calcMatch[0], evaluateCalc(calcMatch[0]) ?? "");
    if (
      evaluated.trim().length === 0 ||
      evaluated.includes("calc(") ||
      evaluated.includes("var(")
    ) {
      continue;
    }
    const colored = convertColors(evaluated);
    if (colored === undefined || colored.includes("oklch(")) {
      continue;
    }
    for (const [prop, value] of expandLogicalProperty(name, colored)) {
      out.push(`${prop}:${value}`);
    }
  }
  return out;
}

/** Utilities live in `@layer utilities` as one flat class selector each. */
function collectClasses(nodes: Node[], into: Map<string, string>, vars: Map<string, string>): void {
  for (const node of nodes) {
    if (node.kind === "at") {
      // A media query would inline the mobile layout into the email.
      if (/^@media|^@supports|^@container/u.test(node.prelude)) {
        continue;
      }
      collectClasses(node.children, into, vars);
      continue;
    }
    const selector = node.prelude.trim();
    const single = /^\.((?:[^\s,.:#[>+~]|\\.)+)$/u.exec(selector);
    if (single === null || node.decls.trim().length === 0) {
      continue;
    }
    const className = (single[1] ?? "").replaceAll("\\.", ".").replaceAll("\\/", "/");
    const declarations = resolveDeclarations(node.decls, vars);
    if (declarations.length > 0) {
      into.set(className, declarations.join(";"));
    }
  }
}

function renderModule(styles: Map<string, string>): string {
  const entries = [...styles.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, value]) => `\t${JSON.stringify(name)}: ${JSON.stringify(value)},`)
    .join("\n");
  return `// Generated by scripts/email-styles.ts. Do not edit by hand.
// Every class the app can put in an exported page, with its declarations
// resolved to values a mail client understands.

const EMAIL_STYLES: Record<string, string> = {
${entries}
};

export default EMAIL_STYLES;
`;
}

/**
 * The output sits under `src`, so `format:check` reads it like any other
 * source file. Format it here, with the same defaults, or the check fails on
 * a file nobody is allowed to edit by hand.
 */
async function formatModule(source: string): Promise<string> {
  const result = await format(OUT_FILE, source);
  const first = result.errors[0];
  if (first !== undefined) {
    throw new Error(`Cannot format ${path.relative(root, OUT_FILE)}: ${first.message ?? "unknown error"}`);
  }
  return result.code;
}

const candidates = [...(await collectCandidates()), ...TEMPLATE_CANDIDATES];
const css = await compileStylesheet(candidates);
const nodes = parseNodes(css);
const vars = new Map<string, string>();
collectVariables(nodes, vars);
const styles = new Map<string, string>();
collectClasses(nodes, styles, vars);
const module = await formatModule(renderModule(styles));

if (CHECK) {
  const current = await readFile(OUT_FILE, "utf8").catch(() => "");
  if (current !== module) {
    console.error("email-styles.generated.ts is stale. Run: bun scripts/email-styles.ts");
    process.exit(1);
  }
  console.log(`email-styles up to date (${String(styles.size)} classes)`);
} else {
  await writeFile(OUT_FILE, module);
  console.log(`wrote ${path.relative(root, OUT_FILE)} with ${String(styles.size)} classes`);
}
