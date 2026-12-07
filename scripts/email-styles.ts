/**
 * Generate the class-to-style map the email inliner uses.
 *
 * A mail client has no stylesheet, so every declaration has to travel on the
 * element itself. This builds the map from the same Tailwind stylesheet the app
 * ships, so an exported page keeps the styling the app shows.
 *
 * What can be in the map: one class selector with declarations that resolve to
 * plain values. What cannot, and is therefore absent:
 *
 * - variants (`hover:`, `dark:`, `before:`, `[&>p]:`), because they need a
 *   selector around the element;
 * - pseudo-elements and descendant selectors (`divide-y`, `space-y-*`), for
 *   the same reason;
 * - the base block (`*`, `html`), which has no class to attach to.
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
 * Classes that never reach the source scanner.
 *
 * Page templates live in the content repo, so Tailwind never sees the classes
 * their authors write. The old hand-written map promised these callout-box
 * utilities; keep them so existing templates do not lose their styling.
 *
 * The rest are the defaults rehype-harden puts on the placeholder it injects
 * when it blocks an image or a link. That package is not a Tailwind source.
 */
const SAFELIST_CANDIDATES = [
  "bg-amber-50",
  "bg-blue-50",
  "bg-gray-200",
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
  "text-gray-500",
  "text-gray-600",
  "text-green-800",
  "text-purple-800",
  "text-red-800",
  "w-1/2",
  "w-2/3",
];

const BASE_CHAR = /[A-Za-z0-9_\-./[\]!:]/u;
const BRACKET_CHAR = /[A-Za-z0-9_\-./[\]():#%,!]/u;

/**
 * Pull class-like tokens out of source text.
 *
 * A plain word scan stops at the first bracket character, so arbitrary values
 * such as `max-h-[min(70vh,40rem)]` arrive as fragments and never compile.
 * Once a `[` opens, keep reading until its matching `]`, allowing the
 * characters that show up inside an arbitrary value: `(`, `)`, `,`, `#`, `%`
 * and `!`.
 */
function scanTokens(text: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (!BASE_CHAR.test(text[i] ?? "")) {
      i += 1;
      continue;
    }
    let j = i;
    let brackets = 0;
    while (j < text.length) {
      const char = text[j] ?? "";
      if (char === "[") {
        brackets += 1;
        j += 1;
        continue;
      }
      if (char === "]") {
        brackets = Math.max(0, brackets - 1);
        j += 1;
        continue;
      }
      if (!(brackets > 0 ? BRACKET_CHAR : BASE_CHAR).test(char)) {
        break;
      }
      j += 1;
    }
    if (j > i) {
      tokens.push(text.slice(i, j));
    }
    i = j > i ? j : i + 1;
  }
  return tokens;
}

/** A colon outside brackets marks a variant, and a variant cannot be inlined. */
function hasTopLevelColon(token: string): boolean {
  let depth = 0;
  for (const char of token) {
    if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth = Math.max(0, depth - 1);
    } else if (char === ":" && depth === 0) {
      return true;
    }
  }
  return false;
}

/** The utility a variant wraps: `hover:bg-x` -> `bg-x`. */
function utilityAfterVariants(token: string): string | undefined {
  let depth = 0;
  let lastColon = -1;
  for (let i = 0; i < token.length; i += 1) {
    const char = token[i];
    if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth = Math.max(0, depth - 1);
    } else if (char === ":" && depth === 0) {
      lastColon = i;
    }
  }
  if (lastColon === -1) {
    return undefined;
  }
  const utility = token.slice(lastColon + 1);
  return utility.length > 0 ? utility : undefined;
}

/**
 * Scan the app for class-like tokens. Unknown ones cost nothing: Tailwind drops
 * them. Only variants are filtered out here; a slash is either a fraction
 * (`w-1/2`), an arbitrary value (`aspect-[16/9]`) or an opacity modifier
 * (`bg-sidebar/80`), and all three can be inlined.
 *
 * A variant still names a utility. `translate-x-1` only appears in the source
 * as `data-[side=right]:translate-x-1`, so keep the bare utility as a
 * candidate as well: the variant cannot be inlined, but the utility can if a
 * page uses it on its own.
 */
async function collectCandidates(variants: string[]): Promise<string[]> {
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
    for (const token of scanTokens(await readFile(file, "utf8"))) {
      tokens.add(token);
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
  const kept: string[] = [];
  for (const token of [...tokens].toSorted()) {
    if (hasTopLevelColon(token)) {
      variants.push(token);
      const utility = utilityAfterVariants(token);
      if (utility !== undefined) {
        kept.push(utility);
      }
    } else {
      kept.push(token);
    }
  }
  return [...new Set(kept)];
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

interface Block {
  decls: string;
  nodes: Node[];
}

/**
 * Parse a block body into its own declarations and any nested blocks.
 *
 * A utility can carry both. `bg-sidebar/80` declares its fallback colour and
 * then nests an `@supports` block with the color-mix version, so a parser that
 * treats the rule as either declarations or children loses the class.
 */
function parseBlock(src: string): Block {
  const block: Block = { decls: "", nodes: [] };
  let buffer = "";
  let parens = 0;
  let i = 0;
  const flush = (): void => {
    const text = buffer.trim();
    buffer = "";
    // `@layer a, b;` is a statement, not a declaration.
    if (text.length > 0 && !text.startsWith("@")) {
      block.decls += `${text};`;
    }
  };
  while (i < src.length) {
    const char = src[i] ?? "";
    if (char === "(") {
      parens += 1;
      buffer += char;
      i += 1;
      continue;
    }
    if (char === ")") {
      parens = Math.max(0, parens - 1);
      buffer += char;
      i += 1;
      continue;
    }
    if (parens > 0) {
      buffer += char;
      i += 1;
      continue;
    }
    if (char === ";") {
      flush();
      i += 1;
      continue;
    }
    if (char === "{") {
      const prelude = buffer.trim();
      buffer = "";
      let depth = 1;
      let j = i + 1;
      while (j < src.length && depth > 0) {
        if (src[j] === "{") {
          depth += 1;
        } else if (src[j] === "}") {
          depth -= 1;
        }
        j += 1;
      }
      if (depth !== 0) {
        throw new Error("Cannot parse the compiled stylesheet: missing closing brace");
      }
      const inner = parseBlock(src.slice(i + 1, j - 1));
      block.nodes.push({
        kind: prelude.startsWith("@") ? "at" : "rule",
        prelude,
        decls: inner.decls,
        children: inner.nodes,
      });
      i = j;
      continue;
    }
    buffer += char;
    i += 1;
  }
  flush();
  return block;
}

function parseNodes(src: string): Node[] {
  return parseBlock(src).nodes;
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
  // A long shadow value nests several variables, and only one is replaced per
  // pass, so give the loop room.
  for (let pass = 0; pass < 25; pass += 1) {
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

interface CalcAtom {
  n: number;
  unit: string;
}

/** Convert an absolute length to px. `em` stays out: it depends on the parent. */
function toPx(atom: CalcAtom): number | undefined {
  if (atom.unit === "px") {
    return atom.n;
  }
  if (atom.unit === "rem") {
    return atom.n * 16;
  }
  return undefined;
}

/**
 * Evaluate calc() to one number and unit.
 *
 * Tailwind mixes rem and px in the radius scale, so a sum with two units is
 * converted to px at 16px per rem instead of being rejected. `rounded-full`
 * compiles to `calc(infinity * 1px)`, which becomes the usual 9999px.
 */
function evaluateCalc(value: string): string | undefined {
  const inner = value.startsWith("calc(") && value.endsWith(")") ? value.slice(5, -1) : undefined;
  if (inner === undefined) {
    return value.includes("(") ? undefined : value;
  }
  const tokens = inner.match(/-?(?:\d*\.?\d+|infinity)(?:[a-z%]+)?|[*/+()-]/giu);
  if (tokens === null) {
    return undefined;
  }
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const parseAtom = (): CalcAtom | undefined => {
    const token = peek();
    if (token === undefined) {
      return undefined;
    }
    if (token === "(") {
      pos += 1;
      const nested = parseSum();
      if (peek() === ")") {
        pos += 1;
      }
      return nested;
    }
    if (token === "-") {
      pos += 1;
      const atom = parseAtom();
      return atom === undefined ? undefined : { n: -atom.n, unit: atom.unit };
    }
    const number = /^(-?(?:\d*\.?\d+|infinity))([a-z%]*)$/iu.exec(token);
    if (number === null) {
      return undefined;
    }
    pos += 1;
    const text = (number[1] ?? "").toLowerCase();
    const n = text === "infinity" ? Infinity : text === "-infinity" ? -Infinity : Number(number[1]);
    return { n, unit: number[2] ?? "" };
  };
  const parseProduct = (): CalcAtom | undefined => {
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
  const parseSum = (): CalcAtom | undefined => {
    let left = parseProduct();
    while (left !== undefined && (peek() === "+" || peek() === "-")) {
      const op = peek();
      pos += 1;
      const right = parseProduct();
      if (right === undefined) {
        return undefined;
      }
      if (right.unit !== left.unit) {
        // A unitless zero takes the other side's unit.
        if (left.unit === "" && left.n === 0) {
          left = { n: op === "+" ? right.n : -right.n, unit: right.unit };
          continue;
        }
        if (right.unit === "" && right.n === 0) {
          continue;
        }
        const leftPx = toPx(left);
        const rightPx = toPx(right);
        if (leftPx === undefined || rightPx === undefined) {
          return undefined;
        }
        left = { n: op === "+" ? leftPx + rightPx : leftPx - rightPx, unit: "px" };
        continue;
      }
      left = { n: op === "+" ? left.n + right.n : left.n - right.n, unit: left.unit };
    }
    return left;
  };
  const result = parseSum();
  if (result === undefined || pos !== tokens.length) {
    return undefined;
  }
  if (Number.isNaN(result.n)) {
    return undefined;
  }
  const unit = result.unit;
  if (!Number.isFinite(result.n)) {
    return `${result.n > 0 ? "9999" : "-9999"}${unit.length > 0 ? unit : "px"}`;
  }
  const rounded = Number(result.n.toFixed(5));
  return `${String(rounded)}${unit}`;
}

const unreducedCalcs: string[] = [];

/** Replace every calc() in a value. One that does not reduce drops the declaration. */
function replaceCalcs(value: string, context: string): string | undefined {
  let out = "";
  let i = 0;
  while (i < value.length) {
    const start = value.indexOf("calc(", i);
    if (start === -1) {
      return out + value.slice(i);
    }
    out += value.slice(i, start);
    let depth = 1;
    let j = start + 5;
    while (j < value.length && depth > 0) {
      if (value[j] === "(") {
        depth += 1;
      } else if (value[j] === ")") {
        depth -= 1;
      }
      j += 1;
    }
    if (depth !== 0) {
      unreducedCalcs.push(`${context}: ${value.slice(start)}`);
      return undefined;
    }
    const expression = value.slice(start, j);
    const reduced = evaluateCalc(expression);
    if (reduced === undefined) {
      unreducedCalcs.push(`${context}: ${expression}`);
      return undefined;
    }
    out += reduced;
    i = j;
  }
  return out;
}

interface Rgb {
  r: number;
  g: number;
  b: number;
  alpha: number;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function parseAlpha(text: string | undefined): number {
  if (text === undefined) {
    return 1;
  }
  const value = text.trim();
  if (value === "none") {
    return 0;
  }
  if (value.endsWith("%")) {
    const percent = Number(value.slice(0, -1));
    return Number.isFinite(percent) ? percent / 100 : Number.NaN;
  }
  return Number(value);
}

function parseNone(text: string | undefined): number {
  if (text === undefined || text.toLowerCase() === "none") {
    return 0;
  }
  return text.endsWith("%") ? Number(text.slice(0, -1)) / 100 : Number(text);
}

/** oklch to sRGB. Mail clients do not parse oklch. */
function oklchToRgb(args: string): Rgb | undefined {
  const parts = args.trim().split(/\s+/u);
  if (parts.length < 3) {
    return undefined;
  }
  const lightness = parseNone(parts[0]);
  const chroma = parseNone(parts[1]);
  const hueText = (parts[2] ?? "").toLowerCase().replace(/deg$/u, "");
  const hue = hueText === "none" ? 0 : Number(hueText);
  const slash = parts.indexOf("/");
  const alpha = parseAlpha(slash === -1 ? undefined : parts[slash + 1]);
  if (![lightness, chroma, hue, alpha].every(Number.isFinite)) {
    return undefined;
  }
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
    const clamped = clamp01(channel);
    const encoded = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
    return Math.round(clamp01(encoded) * 255);
  });
  const [r, g, bl] = channels;
  if (r === undefined || g === undefined || bl === undefined) {
    return undefined;
  }
  return { r, g, b: bl, alpha: clamp01(alpha) };
}

function formatRgb(rgb: Rgb): string {
  const hex = `#${[rgb.r, rgb.g, rgb.b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
  if (rgb.alpha >= 1) {
    return hex;
  }
  return `rgba(${String(rgb.r)}, ${String(rgb.g)}, ${String(rgb.b)}, ${String(Number(rgb.alpha.toFixed(4)))})`;
}

/** Split on commas that are not inside a function call. */
function splitTopLevel(value: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of value) {
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth = Math.max(0, depth - 1);
    }
    if (char === separator && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

function colorToRgb(value: string): Rgb | undefined {
  const text = value.trim();
  const oklch = /^oklch\(([^()]*)\)$/u.exec(text);
  if (oklch !== null) {
    return oklchToRgb(oklch[1] ?? "");
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/iu.exec(text);
  if (hex !== null) {
    const digits = hex[1] ?? "";
    const full = digits.length === 3 ? [...digits].map((digit) => digit + digit).join("") : digits;
    return {
      r: Number.parseInt(full.slice(0, 2), 16),
      g: Number.parseInt(full.slice(2, 4), 16),
      b: Number.parseInt(full.slice(4, 6), 16),
      alpha: 1,
    };
  }
  const rgb = /^rgba?\(([^()]*)\)$/u.exec(text);
  if (rgb !== null) {
    const channels = splitTopLevel(rgb[1] ?? "", "/").map((part) => part.trim());
    const numbers = (channels[0] ?? "").split(/[\s,]+/u).filter((part) => part.length > 0);
    const [rText, gText, bText] = numbers;
    if (rText === undefined || gText === undefined || bText === undefined) {
      return undefined;
    }
    const channel = (text2: string): number => (text2.endsWith("%") ? Number(text2.slice(0, -1)) * 2.55 : Number(text2));
    const r = channel(rText);
    const g = channel(gText);
    const b = channel(bText);
    const alpha = parseAlpha(channels[1]);
    if (![r, g, b, alpha].every(Number.isFinite)) {
      return undefined;
    }
    return { r: Math.round(clamp01(r / 255) * 255), g: Math.round(clamp01(g / 255) * 255), b: Math.round(clamp01(b / 255) * 255), alpha: clamp01(alpha) };
  }
  return undefined;
}

/** `color-mix(in oklab, <color> 80%, transparent)` is the colour at 80% alpha. */
function parseColorMix(args: string): string | undefined {
  const parts = splitTopLevel(args, ",").map((part) => part.trim());
  const [space, colorPart, other] = parts;
  if (space === undefined || colorPart === undefined || other === undefined) {
    return undefined;
  }
  if (!/^in\s+[a-z-]+$/iu.test(space) || other.toLowerCase() !== "transparent") {
    return undefined;
  }
  const match = /^(.+?)\s+(\d*\.?\d+)%$/u.exec(colorPart);
  if (match === null) {
    return undefined;
  }
  const rgb = colorToRgb(match[1] ?? "");
  const percent = Number(match[2]);
  if (rgb === undefined || !Number.isFinite(percent)) {
    return undefined;
  }
  const alpha = clamp01(rgb.alpha * (percent / 100));
  return `rgba(${String(rgb.r)}, ${String(rgb.g)}, ${String(rgb.b)}, ${String(Number(alpha.toFixed(4)))})`;
}

/** Replace every call of `name(...)` in a value. */
function replaceCall(
  value: string,
  name: string,
  replacer: (args: string) => string | undefined,
): string | undefined {
  let out = "";
  let i = 0;
  while (i < value.length) {
    const start = value.indexOf(`${name}(`, i);
    if (start === -1) {
      return out + value.slice(i);
    }
    out += value.slice(i, start);
    let depth = 1;
    let j = start + name.length + 1;
    while (j < value.length && depth > 0) {
      if (value[j] === "(") {
        depth += 1;
      } else if (value[j] === ")") {
        depth -= 1;
      }
      j += 1;
    }
    if (depth !== 0) {
      return undefined;
    }
    const replacement = replacer(value.slice(start + name.length + 1, j - 1));
    if (replacement === undefined) {
      return undefined;
    }
    out += replacement;
    i = j;
  }
  return out;
}

function convertColors(value: string): string | undefined {
  const mixed = replaceCall(value, "color-mix", parseColorMix);
  if (mixed === undefined) {
    return undefined;
  }
  const converted = replaceCall(mixed, "oklch", (args) => {
    const rgb = oklchToRgb(args);
    return rgb === undefined ? undefined : formatRgb(rgb);
  });
  if (converted === undefined) {
    return undefined;
  }
  return /(?:color-mix|oklab|lab|hwb|lch)\(/u.test(converted) ? undefined : converted;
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

/** Overlay a rule's own custom properties on the global table. */
function overlayCustomProperties(decls: string, vars: Map<string, string>): Map<string, string> {
  const local = new Map(vars);
  for (const [name, value] of parseDeclarations(decls)) {
    if (name.startsWith("--")) {
      local.set(name, value);
    }
  }
  return local;
}

/** Collapse whitespace runs outside quoted strings; var() fallbacks leave gaps. */
function collapseWhitespace(value: string): string {
  let out = "";
  let quote: string | undefined;
  for (const char of value) {
    if (quote !== undefined) {
      out += char;
      if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      continue;
    }
    if (/\s/u.test(char)) {
      if (!out.endsWith(" ")) {
        out += " ";
      }
      continue;
    }
    out += char;
  }
  return out.trim();
}

function resolveDeclarations(
  decls: string,
  vars: Map<string, string>,
  context: string,
): string[] {
  const out: string[] = [];
  for (const [name, rawValue] of parseDeclarations(decls)) {
    if (name.startsWith("--")) {
      continue;
    }
    const substituted = substituteVariables(rawValue, vars);
    if (substituted === undefined) {
      continue;
    }
    const evaluated = replaceCalcs(collapseWhitespace(substituted), `${context} ${name}`);
    if (evaluated === undefined || evaluated.trim().length === 0 || evaluated.includes("var(")) {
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

interface CollectedStyle {
  declarations: string;
  rank: number;
}

/** Utilities live in `@layer utilities` as one flat class selector each. */
function collectClasses(
  nodes: Node[],
  into: Map<string, CollectedStyle>,
  vars: Map<string, string>,
  nextRank: () => number,
): void {
  for (const node of nodes) {
    if (node.kind === "at") {
      // A media query would inline the mobile layout into the email.
      if (/^@media|^@supports|^@container/u.test(node.prelude)) {
        continue;
      }
      collectClasses(node.children, into, vars, nextRank);
      continue;
    }
    const selector = node.prelude.trim();
    const single = /^\.((?:[^\s,.:#[>+~]|\\.)+)$/u.exec(selector);
    if (single === null) {
      continue;
    }
    // Tailwind escapes every character that is special in a selector. Undo all
    // of them: a key of `h-\[46px\]` can never match `classList`.
    const className = (single[1] ?? "").replace(/\\(.)/gu, "$1");
    const rank = nextRank();
    const localVars = overlayCustomProperties(node.decls, vars);
    const merged = new Map<string, string>();
    const add = (declarations: string[]): void => {
      for (const declaration of declarations) {
        const colon = declaration.indexOf(":");
        if (colon > 0) {
          merged.set(declaration.slice(0, colon), declaration);
        }
      }
    };
    add(resolveDeclarations(node.decls, localVars, `.${className}`));
    // The nested @supports block holds the color-mix value for an opacity
    // modifier. A mail client has no @supports, so take that value when it
    // resolves instead of the base colour.
    for (const child of node.children) {
      if (child.kind === "at" && /^@supports/u.test(child.prelude)) {
        add(resolveDeclarations(child.decls, localVars, `.${className}`));
      }
    }
    if (merged.size > 0) {
      into.set(className, { declarations: [...merged.values()].join(";"), rank });
    }
  }
}

function renderModule(styles: Map<string, CollectedStyle>): string {
  const entries = [...styles.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(
      ([name, style]) =>
        `\t${JSON.stringify(name)}: { declarations: ${JSON.stringify(style.declarations)}, rank: ${String(style.rank)} },`,
    )
    .join("\n");
  return `// Generated by scripts/email-styles.ts. Do not edit by hand.
// Declarations for the single-class utilities an exported page can use,
// resolved to values a mail client understands. Variants (hover:, dark:,
// before:), pseudo-elements, descendant selectors and the base block are not
// here: none of them can be written as one inline style on the element that
// carries the class.

const EMAIL_STYLES: Record<string, { declarations: string; rank: number }> = {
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

/** Variant tokens found in the sources. They cannot be inlined; kept for diagnostics. */
const variants: string[] = [];
const candidates = [...(await collectCandidates(variants)), ...SAFELIST_CANDIDATES];
const css = await compileStylesheet(candidates);
const nodes = parseNodes(css);
const vars = new Map<string, string>();
collectVariables(nodes, vars);
const styles = new Map<string, CollectedStyle>();
let rank = 0;
collectClasses(nodes, styles, vars, () => {
  const current = rank;
  rank += 1;
  return current;
});

for (const message of unreducedCalcs) {
  console.error(`email-styles: dropped a declaration with an irreducible calc (${message})`);
}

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
