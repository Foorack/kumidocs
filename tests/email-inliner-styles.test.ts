import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import EMAIL_STYLES from "@/components/viewer/email-styles.generated";

function declarationsOf(className: string): string | undefined {
  return Object.hasOwn(EMAIL_STYLES, className) ? EMAIL_STYLES[className]?.declarations : undefined;
}

function valueOf(className: string, property: string): string | undefined {
  const declarations = declarationsOf(className);
  if (declarations === undefined) {
    return undefined;
  }
  for (const declaration of declarations.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon > 0 && declaration.slice(0, colon) === property) {
      return declaration.slice(colon + 1);
    }
  }
  return undefined;
}

describe("email class map", () => {
  it("reduces the radius scale to one value, including mixed calc() units", () => {
    expect(valueOf("rounded-sm", "border-radius")).toBe("6px");
    expect(valueOf("rounded-md", "border-radius")).toBe("8px");
    expect(valueOf("rounded-xl", "border-radius")).toBe("14px");
    expect(valueOf("rounded-full", "border-radius")).toBe("9999px");
  });

  it("resolves a shadow from the variables the class sets, not their defaults", () => {
    expect(valueOf("shadow-sm", "box-shadow")).toBe(
      "0 0 #0000, 0 0 #0000, 0 0 #0000, 0 0 #0000, 0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)",
    );
  });

  it("resolves a ring from the variables the class sets", () => {
    expect(valueOf("ring-1", "box-shadow")).toBe(
      "0 0 #0000, 0 0 #0000, 0 0 #0000, 0 0 0 1px currentcolor, 0 0 #0000",
    );
  });

  it("resolves a translate from the variables the class sets", () => {
    expect(valueOf("translate-x-1", "translate")).toBe("0.25rem 0");
  });

  it("converts an achromatic oklch colour whose hue is none", () => {
    expect(valueOf("text-neutral-500", "color")).toBe("#737373");
  });

  it("keeps no CSS escape in a key, so classList can reach every entry", () => {
    for (const key of Object.keys(EMAIL_STYLES)) {
      expect(key).not.toContain("\\");
    }
  });

  it("keeps arbitrary values reachable from classList", () => {
    const { document } = parseHTML("<!doctype html><html><body></body></html>");
    const element = document.createElement("div");
    for (const className of ["h-[46px]", "max-h-[300px]", "max-w-[80vw]"]) {
      element.className = className;
      expect(element.classList.contains(className)).toBe(true);
      expect(declarationsOf(className)).toBeDefined();
    }
  });

  it("compiles arbitrary values that contain punctuation", () => {
    expect(valueOf("text-[var(--sdm-c,inherit)]", "color")).toBe("inherit");
    expect(valueOf("max-h-[min(70vh,40rem)]", "max-height")).toBe("min(70vh, 40rem)");
  });

  it("compiles fractions instead of treating the slash as an opacity modifier", () => {
    expect(valueOf("w-1/2", "width")).toBe("50%");
    expect(valueOf("w-2/3", "width")).toBe("66.66667%");
  });

  it("resolves an opacity modifier to rgba", () => {
    expect(valueOf("bg-sidebar/80", "background-color")).toBe("rgba(239, 242, 247, 0.8)");
    expect(valueOf("border-muted-foreground/30", "border-color")).toBe(
      "rgba(100, 105, 114, 0.3)",
    );
  });

  it("has no values a mail client cannot parse", () => {
    for (const [className, style] of Object.entries(EMAIL_STYLES)) {
      expect(style.declarations, className).not.toContain("var(");
      expect(style.declarations, className).not.toContain("oklch(");
    }
  });
});
