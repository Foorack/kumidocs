import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import inlineEmailHtml from "@/components/viewer/email-inliner";

function inlineStyleFor(className: string, inlineStyle?: string): string {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const element = document.createElement("div");
  element.className = className;
  if (inlineStyle !== undefined) {
    element.setAttribute("style", inlineStyle);
  }
  const html = inlineEmailHtml(element, "Test");
  const parsed = parseHTML(html).document;
  return parsed.querySelector("div")?.getAttribute("style") ?? "";
}

describe("email inliner cascade", () => {
  it("applies conflicting utilities in stylesheet order", () => {
    // .p-4 comes after .p-2 in the compiled stylesheet, so the browser keeps
    // 1rem even though p-2 is last in the class attribute.
    const style = inlineStyleFor("p-4 p-2");
    expect(style).toContain("padding:1rem");
    expect(style).not.toContain("padding:0.5rem");
  });

  it("keeps a longhand that the stylesheet places after the shorthand", () => {
    // .pl-4 comes after .p-2, so left padding survives the shorthand.
    expect(inlineStyleFor("pl-4 p-2")).toContain("padding:0.5rem; padding-left:1rem");
  });

  it("resolves two text sizes in stylesheet order", () => {
    expect(inlineStyleFor("text-xs text-sm")).toContain("font-size:0.75rem");
  });

  it("lets an inline style beat every class", () => {
    const style = inlineStyleFor("text-sm", "font-size:20px");
    expect(style).toContain("font-size:20px");
    expect(style).not.toContain("font-size:0.875rem");
  });
});
