import type { PageTemplateDef } from "@/lib/page";

/** A4 width in CSS pixels, shared by the viewer and the CLI renderer. */
const A4_WIDTH = 794;

/** Inline style for the outer page wrapper. Kept as text so linkedom can use it too. */
const PAGE_WRAPPER_STYLE = `margin-left: 1px; outline: 1px solid var(--border, #000000); width: ${String(A4_WIDTH)}px;`;

type ParseDocument = (html: string) => Document;

const parseWithDomParser = (html: string): Document =>
  new DOMParser().parseFromString(html, "text/html");

function buildTemplateVars(
  title: string,
  pageVars?: Record<string, string>,
): Record<string, string> {
  const vars: Record<string, string> = {
    date: new Date().toISOString().slice(0, 10),
    title,
  };
  if (pageVars) {
    for (const [key, val] of Object.entries(pageVars)) {
      vars[key] = val;
    }
  }
  return vars;
}

const HTML_ESCAPES: Record<string, string> = {
  '"': "&quot;",
  "&": "&amp;",
  "'": "&#39;",
  "<": "&lt;",
  ">": "&gt;",
};

function escapeHtml(value: string): string {
  return value.replaceAll(/[&<>"']/gu, (char) => HTML_ESCAPES[char] ?? char);
}

/** Substitute `{{key}}` with escaped values. Only the template's own markup is HTML. */
function interp(template: string, vars: Record<string, string>): string {
  let result = template;
  for (const [key, val] of Object.entries(vars)) {
    result = result.replaceAll(`{{${key}}}`, escapeHtml(val));
  }
  return result;
}

// Templates are configuration, but `.kumidocs.json` is writable through the
// app. Strip the constructs that turn an editor into script execution in every
// viewer's browser. Layout, styling and images are kept.
const UNSAFE_TEMPLATE_TAGS = new Set([
  "base",
  "embed",
  "form",
  "iframe",
  "link",
  "meta",
  "object",
  "script",
]);
const URL_ATTRIBUTES = new Set(["action", "formaction", "href", "src", "xlink:href"]);
// srcdoc always holds an HTML document, so it is never allowed.
const DROPPED_ATTRIBUTES = new Set(["srcdoc"]);
const DANGEROUS_URL_RE = /^(?:javascript|vbscript|data:(?!image\/))/iu;

/** Remove script-capable markup from a page template string. */
function sanitizeTemplate(html: string, parseDocument: ParseDocument = parseWithDomParser): string {
  const doc = parseDocument(html);
  for (const el of doc.body.querySelectorAll("*")) {
    if (UNSAFE_TEMPLATE_TAGS.has(el.tagName.toLowerCase())) {
      el.remove();
      continue;
    }
    for (const attr of el.attributes) {
      const name = attr.name.toLowerCase();
      const dangerous =
        name.startsWith("on") ||
        DROPPED_ATTRIBUTES.has(name) ||
        (URL_ATTRIBUTES.has(name) && DANGEROUS_URL_RE.test(attr.value.trim()));
      if (dangerous) {
        el.removeAttribute(attr.name);
      }
    }
  }
  return doc.body.innerHTML;
}

/** Fill a template's `{{content}}` slot with already-rendered markdown HTML. */
function composeTemplate(
  template: PageTemplateDef,
  contentHtml: string,
  vars: Record<string, string>,
  parseDocument?: ParseDocument,
): string {
  let result = sanitizeTemplate(template.template, parseDocument);
  result = interp(result, vars);
  return result.replace("{{content}}", contentHtml);
}

export {
  A4_WIDTH,
  PAGE_WRAPPER_STYLE,
  buildTemplateVars,
  composeTemplate,
  escapeHtml,
  interp,
  sanitizeTemplate,
};
export type { ParseDocument };
