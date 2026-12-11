import { describe, expect, it } from "bun:test";
import { extensionToType, isReadOnlyPath } from "@/lib/filetypes";

describe("file types", () => {
  it("maps .eml to email and .pdf to pdf, whatever the case and dot", () => {
    expect(extensionToType("eml")).toBe("email");
    expect(extensionToType(".EML")).toBe("email");
    expect(extensionToType("pdf")).toBe("pdf");
    expect(extensionToType(".PDF")).toBe("pdf");
  });

  it("treats a message and a document as read-only, and nothing else", () => {
    expect(isReadOnlyPath("mail/inbox/hello.eml")).toBe(true);
    expect(isReadOnlyPath("files/report.pdf")).toBe(true);
    expect(isReadOnlyPath("hello.eml.md")).toBe(false);
    expect(isReadOnlyPath("report.pdf.md")).toBe(false);
    expect(isReadOnlyPath("notes.md")).toBe(false);
    expect(isReadOnlyPath("script.ts")).toBe(false);
  });
});
