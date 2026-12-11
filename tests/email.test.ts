import { describe, expect, it } from "bun:test";
import { parseEmail, replaceCidUrls, sanitizeEmailHtml } from "@/lib/email";
import { extensionToType, isEmailPath } from "@/lib/filetypes";

function message(headers: string, body: string): string {
  return `${headers}\r\n\r\n${body}`;
}

describe("parseEmail", () => {
  it("reads folded headers and decodes an encoded subject and sender", () => {
    const raw = message(
      [
        "From: =?UTF-8?B?SsO2cm4=?= <jorn@example.com>",
        "To: a@example.com, \"B, b\" <b@example.com>",
        "Subject: =?utf-8?Q?Hej_d=C3=A4r?=",
        "Subject-Continued: ignored",
        "Date: Wed, 10 Dec 2026 12:00:00 +0100",
        "Content-Type: text/plain; charset=utf-8",
      ].join("\r\n"),
      "Hej\r\n",
    );
    const email = parseEmail(raw);
    expect(email.subject).toBe("Hej där");
    expect(email.from).toBe("Jörn <jorn@example.com>");
    expect(email.to).toEqual(["a@example.com", '"B, b" <b@example.com>']);
    expect(email.date).toBe("Wed, 10 Dec 2026 12:00:00 +0100");
    expect(email.text).toBe("Hej\n");
  });

  it("unfolds a header split over two lines", () => {
    const raw = message("Subject: Hello\n World\nContent-Type: text/plain", "x");
    expect(parseEmail(raw).subject).toBe("Hello World");
  });

  it("prefers the HTML part of a multipart/alternative message", () => {
    const body = [
      "--B1",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Plain version",
      "--B1",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>HTML <b>version</b></p>",
      "--B1--",
      "",
    ].join("\r\n");
    const email = parseEmail(
      message('Content-Type: multipart/alternative; boundary="B1"', body),
    );
    expect(email.html).toContain("<b>version</b>");
    expect(email.text).toBe("Plain version");
    expect(email.attachments).toEqual([]);
  });

  it("decodes quoted-printable text as the charset it declares", () => {
    const raw = message(
      [
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: quoted-printable",
      ].join("\r\n"),
      "Hej=20d=C3=A4r=0Arad 2",
    );
    const email = parseEmail(raw);
    expect(email.text).toContain("Hej där");
    expect(email.text).toContain("rad 2");
  });

  it("decodes a windows-1252 body", () => {
    const raw = message(
      [
        "Content-Type: text/plain; charset=windows-1252",
        "Content-Transfer-Encoding: quoted-printable",
      ].join("\r\n"),
      "caf=E9",
    );
    expect(parseEmail(raw).text).toContain("café");
  });

  it("lists an attachment with its decoded size, not its encoded size", () => {
    const body = [
      "--X",
      "Content-Type: text/plain",
      "",
      "Body",
      "--X",
      "Content-Type: application/pdf",
      'Content-Disposition: attachment; filename="report.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      "JVBERi0xLjQK",
      "--X--",
      "",
    ].join("\r\n");
    const email = parseEmail(message("Content-Type: multipart/mixed; boundary=X", body));
    expect(email.text).toBe("Body");
    expect(email.attachments).toHaveLength(1);
    const [attachment] = email.attachments;
    expect(attachment?.filename).toBe("report.pdf");
    expect(attachment?.contentType).toBe("application/pdf");
    expect(attachment?.size).toBe(9);
  });

  it("reads an RFC 2231 filename", () => {
    const body = [
      "--X",
      "Content-Type: text/plain",
      "",
      "Body",
      "--X",
      "Content-Type: application/pdf",
      "Content-Disposition: attachment; filename*=utf-8''r%C3%A9sum%C3%A9.pdf",
      "",
      "x",
      "--X--",
      "",
    ].join("\r\n");
    const email = parseEmail(message("Content-Type: multipart/mixed; boundary=X", body));
    expect(email.attachments[0]?.filename).toBe("résumé.pdf");
  });

  it("keeps a cid image inline and points the body at it", () => {
    const body = [
      "--R",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<p><img src="cid:logo123"></p>',
      "--R",
      "Content-Type: image/png",
      "Content-ID: <logo123>",
      "Content-Transfer-Encoding: base64",
      "",
      "iVBORw0KGgo=",
      "--R--",
      "",
    ].join("\r\n");
    const email = parseEmail(message('Content-Type: multipart/related; boundary="R"', body));
    expect(email.attachments).toEqual([]);
    expect(email.inlineImages.size).toBe(1);
    const html = replaceCidUrls(email.html ?? "", email.inlineImages);
    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  });

  it("returns an empty message instead of throwing on junk", () => {
    const email = parseEmail("not a message at all");
    expect(email.subject).toBe("");
    expect(email.html).toBeUndefined();
    expect(email.text).toBe("");
    expect(email.attachments).toEqual([]);
  });
});

describe("sanitizeEmailHtml", () => {
  it("drops scripts, event handlers, a base tag and javascript: links", () => {
    const html = [
      "<script>alert(1)</script>",
      '<base href="https://evil.example/">',
      '<p onclick="run()">hi <a href="javascript:run()">there</a></p>',
    ].join("");
    const clean = sanitizeEmailHtml(html);
    expect(clean).not.toContain("<script");
    expect(clean).not.toContain("<base");
    expect(clean).not.toContain("onclick");
    expect(clean).not.toContain("javascript:");
    expect(clean).toContain(">hi ");
  });
});

describe("email file type", () => {
  it("maps .eml to email and marks it as a read-only email path", () => {
    expect(extensionToType("eml")).toBe("email");
    expect(extensionToType(".EML")).toBe("email");
    expect(isEmailPath("mail/inbox/hello.eml")).toBe(true);
    expect(isEmailPath("hello.eml.md")).toBe(false);
    expect(isEmailPath("hello.md")).toBe(false);
  });
});
