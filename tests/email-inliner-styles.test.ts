import { describe, expect, it } from "bun:test";
import EMAIL_STYLES from "@/components/viewer/email-styles.generated";

// These are the classes the markdown renderer emits but the old hand-written
// map forgot, so they went out as plain text in exported pages.
const RENDERED_CLASSES = [
  "text-3xl",
  "text-2xl",
  "text-sm",
  "font-mono",
  "bg-muted",
  "rounded",
  "px-1.5",
  "py-0.5",
  "text-primary",
  "underline",
  "mt-6",
  "mb-2",
];

describe("email class map", () => {
  it("resolves font-semibold to a weight a mail client understands", () => {
    expect(EMAIL_STYLES["font-semibold"]).toBe("font-weight:600");
  });

  it("covers the classes the markdown renderer emits", () => {
    for (const className of RENDERED_CLASSES) {
      expect(EMAIL_STYLES[className]).toBeDefined();
    }
  });

  it("has no values a mail client cannot parse", () => {
    for (const declarations of Object.values(EMAIL_STYLES)) {
      expect(declarations).not.toContain("var(");
      expect(declarations).not.toContain("oklch(");
    }
  });
});
