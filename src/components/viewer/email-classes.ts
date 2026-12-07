import EMAIL_STYLES from "./email-styles.generated";

/**
 * Reasons a class can be absent from the generated map.
 *
 * Each one is a limit of writing a single inline style, not a gap in the
 * generator. The names matter: they are what the renderer reports to a
 * template author, and what the coverage test accepts in place of a map entry.
 */
const HANDLED_BY_INLINER = new Set(["space-y-4"]);
const DESCENDANT_SELECTOR = new Set(["divide-border", "divide-y"]);
const RUNTIME_VARIABLE = /-\[var\(--[\w-]+\)\]$/u;

/**
 * Classes remark-gfm puts on the HTML it generates for Markdown, such as a
 * task list. Nothing in `styles/globals.css` styles them, so there is no rule
 * to inline and the export loses nothing. Warning about them would tell a
 * template author to fix classes they never wrote.
 */
const MARKDOWN_SEMANTIC = new Set(["contains-task-list", "task-list-item"]);

/** A colon outside brackets separates a variant from the utility it modifies. */
function hasVariant(className: string): boolean {
  let depth = 0;
  for (const char of className) {
    if (char.startsWith("[")) {
      depth += 1;
    } else if (char.endsWith("]")) {
      depth = Math.max(0, depth - 1);
    } else if (char === ":" && depth === 0) {
      return true;
    }
  }
  return false;
}

function nonInlineableReason(className: string): string | undefined {
  if (hasVariant(className)) {
    return "variant";
  }
  if (className.startsWith("language-")) {
    return "syntax-highlighting language class";
  }
  if (HANDLED_BY_INLINER.has(className)) {
    return "handled by the inliner";
  }
  if (DESCENDANT_SELECTOR.has(className)) {
    return "descendant selector";
  }
  if (RUNTIME_VARIABLE.test(className)) {
    return "runtime CSS variable with no fallback";
  }
  if (MARKDOWN_SEMANTIC.has(className)) {
    return "no rule in the stylesheet";
  }
  return undefined;
}

function hasInlineStyle(className: string): boolean {
  return Object.hasOwn(EMAIL_STYLES, className);
}

interface HasClassList {
  classList: DOMTokenList;
}

function hasClassList(value: ParentNode): value is ParentNode & HasClassList {
  return "classList" in value && typeof (value as { classList?: unknown }).classList === "object";
}

/** Class tokens from every element under `root`, including the root itself. */
function classesIn(root: ParentNode): string[] {
  const classes = new Set<string>();
  if (hasClassList(root)) {
    for (const className of root.classList) {
      classes.add(className);
    }
  }
  for (const element of root.querySelectorAll("[class]")) {
    for (const className of element.classList) {
      classes.add(className);
    }
  }
  return [...classes];
}

/** Classes that will export unstyled: no map entry and no known reason. */
function unmappedClasses(classes: Iterable<string>): string[] {
  const result = new Set<string>();
  for (const className of classes) {
    if (hasInlineStyle(className) || nonInlineableReason(className) !== undefined) {
      continue;
    }
    result.add(className);
  }
  return [...result].toSorted();
}

export { classesIn, hasInlineStyle, nonInlineableReason, unmappedClasses };
