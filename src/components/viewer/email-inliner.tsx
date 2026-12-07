import EMAIL_STYLES from "./email-styles.generated";

// Convert SVG emojis to text. Outlook does not render "data:image/svg+xml",
// and a standalone export cannot reach the /api/emoji route.
function inlineEmojis(clone: HTMLElement): void {
  const doc = clone.ownerDocument;
  const emojiImages = clone.querySelectorAll<HTMLElement>(
    'img[src^="data:image/svg+xml;base64"], img[src*="/api/emoji/"]',
  );
  for (const img of emojiImages) {
    const alt = img.getAttribute("alt") ?? "";
    img.replaceWith(doc.createTextNode(alt));
  }
}

// Strip internal attributes that are meaningless in email
function stripAttributes(clone: HTMLElement): void {
  for (const el of clone.querySelectorAll<HTMLElement>("[data-streamdown],[data-incomplete]")) {
    delete el.dataset.streamdown;
    delete el.dataset.incomplete;
  }
  // React hoists image preloads into the markup. They are dead weight in a
  // standalone document.
  for (const link of clone.querySelectorAll('link[rel="preload"]')) {
    link.remove();
  }
}

// The properties an inline style already sets, so a class can leave them alone.
function declaredProperties(style: string): Set<string> {
  const names = new Set<string>();
  for (const part of style.split(";")) {
    const colon = part.indexOf(":");
    if (colon > 0) {
      names.add(part.slice(0, colon).trim().toLowerCase());
    }
  }
  return names;
}

// A browser resolves two classes that set the same property by stylesheet
// order, not class-attribute order. The map carries each class's position in
// the compiled stylesheet, so apply the earlier rule first and let the later
// one win, the way the browser does.
function addClassStyles(el: HTMLElement, existingStyle: string): string {
  // An inline style is the author's last word, so a class never overrides it.
  const fromInlineStyle = declaredProperties(existingStyle);
  const styles: { declarations: string; index: number; rank: number }[] = [];
  let index = 0;
  for (const className of el.classList) {
    if (Object.hasOwn(EMAIL_STYLES, className)) {
      const style = EMAIL_STYLES[className];
      if (style !== undefined) {
        styles.push({ declarations: style.declarations, index, rank: style.rank });
      }
    }
    index += 1;
  }
  styles.sort((a, b) => a.rank - b.rank || a.index - b.index);
  const collected = new Map<string, string>();
  for (const style of styles) {
    for (const declaration of style.declarations.split(";")) {
      const colon = declaration.indexOf(":");
      if (colon <= 0) {
        continue;
      }
      const property = declaration.slice(0, colon).trim().toLowerCase();
      if (fromInlineStyle.has(property)) {
        continue;
      }
      collected.set(property, declaration.trim());
    }
  }
  if (collected.size === 0) {
    return "";
  }
  return ` ${[...collected.values()].join("; ")};`;
}

const TAG_MARGINS: Record<string, string> = {
  h1: " margin: 0 0 8px;",
  h2: " margin: 0 0 8px;",
  h3: " margin: 0 0 8px;",
  h4: " margin: 0 0 8px;",
  h5: " margin: 0 0 8px;",
  h6: " margin: 0 0 8px;",
  p: " margin: 0 0 1em;",
};

function withBoxModelDefaults(inline: string, existingStyle: string): string {
  let result = inline.trim();
  if (!(result + existingStyle).includes("box-sizing:")) {
    result = `box-sizing: border-box; ${result}`;
  }
  if (!(result + existingStyle).includes("padding:")) {
    result = `padding: 0; ${result}`;
  }
  if (!(result + existingStyle).includes("margin:")) {
    result = `margin: 0; ${result}`;
  }
  return result;
}

/** Apply `space-y-4` to every direct child except the last. */
function applySpaceBetweenChildren(el: HTMLElement): void {
  const children = el.children;
  for (let ci = 0; ci < children.length - 1; ci++) {
    const child = children[ci];
    if (child?.nodeType !== 1) {
      continue;
    }
    const childStyle = child.getAttribute("style") ?? "";
    if (childStyle.includes("margin:") || childStyle.includes("margin-bottom:")) {
      continue;
    }
    const trimmed = childStyle.trim();
    child.setAttribute("style", `${trimmed.length > 0 ? `${trimmed}; ` : ""}margin-bottom: 16px;`);
  }
}

function inlineStyles(el: HTMLElement): void {
  const tag = el.nodeName.toLowerCase();
  const existingStyle = el.getAttribute("style") ?? "";
  const inline = withBoxModelDefaults(
    `${TAG_MARGINS[tag] ?? ""}${addClassStyles(el, existingStyle)}`,
    existingStyle,
  );
  let style = `${inline.trim()} ${existingStyle}`.trim();

  // Replace e.g. var(--border, #000000) with just the fallback value
  style = style.replaceAll(/var\(--[\w-]+,\s*(?<fallback>[^)]+)\)/gu, "$<fallback>");
  if (style.length > 0 && style.at(-1) !== ";") {
    style += ";";
  }
  el.setAttribute("style", style);

  if (el.classList.contains("space-y-4")) {
    applySpaceBetweenChildren(el);
  }
}

// Walk the entire tree and inline attributes
function inlineAttr(el: HTMLElement): void {
  const tag = el.nodeName.toLowerCase();
  // Copy CSS height/width/align onto HTML attribute
  if (tag === "table" && el.style.width.length > 0 && el.style.width.endsWith("%")) {
    el.setAttribute("width", el.style.width);
  }
  if (tag === "table" && el.style.height.length > 0 && el.style.height.endsWith("%")) {
    el.setAttribute("height", el.style.height);
  }
  if (tag === "td" && el.style.width.length > 0 && el.style.width.endsWith("px")) {
    el.setAttribute("width", el.style.width.replaceAll("px", ""));
  }
  if (tag === "td" && el.style.height.length > 0 && el.style.height.endsWith("px")) {
    el.setAttribute("height", el.style.height.replaceAll("px", ""));
  }
  if (tag === "td" && el.style.textAlign.length > 0) {
    el.setAttribute("align", el.style.textAlign);
  }
  if (tag === "td" && el.style.verticalAlign.length > 0) {
    el.setAttribute("valign", el.style.verticalAlign);
  }
}

function escapeTitle(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export default function inlineEmailHtml(clone: HTMLElement, title = "Page"): string {
  inlineEmojis(clone);
  stripAttributes(clone);

  const allElements = [clone, ...clone.querySelectorAll<HTMLElement>("*")];
  for (const el of allElements) {
    inlineStyles(el);
    inlineAttr(el);
  }

  return `<!DOCTYPE html>
<html lang="en" style="margin: 0; padding: 0; box-sizing: border-box;">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Type" content="text/html; charset=utf-8">
    <meta name="color-scheme" content="light">
    <meta name="supported-color-schemes" content="light">
    <title>${escapeTitle(title)}</title>
  </head>
  <body style="margin: 0; padding: 0; box-sizing: border-box;">
    ${clone.outerHTML}
  </body>
</html>`;
}
