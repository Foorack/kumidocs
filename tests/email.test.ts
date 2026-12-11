import { describe, expect, it } from "bun:test";
import type { ParsedEmail } from "@/lib/email";
import { parseEmail, replaceCidUrls, sanitizeEmailHtml } from "@/lib/email";
import { extensionToType, isEmailPath } from "@/lib/filetypes";

function message(headers: string, body: string): string {
  return `${headers}\r\n\r\n${body}`;
}

/** A fixture as it would sit in a file: one byte per character. */
function fileBytes(text: string): Uint8Array {
  return Uint8Array.from(text, (character) => character.codePointAt(0) ?? 0);
}

function parse(raw: string): ParsedEmail {
  return parseEmail(fileBytes(raw));
}

/** A fixture whose non-ASCII text is really UTF-8 on the wire. */
function parseUtf8(raw: string): ParsedEmail {
  return parseEmail(new TextEncoder().encode(raw));
}

/** One attachment in a message, named by its disposition header. */
function attachmentNamed(disposition: string): ParsedEmail {
  const body = [
    "--X",
    "Content-Type: text/plain",
    "",
    "Body",
    "--X",
    "Content-Type: application/pdf",
    `Content-Disposition: ${disposition}`,
    "",
    "x",
    "--X--",
    "",
  ].join("\r\n");
  return parseUtf8(message("Content-Type: multipart/mixed; boundary=X", body));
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
    const email = parse(raw);
    expect(email.subject).toBe("Hej där");
    expect(email.from).toBe("Jörn <jorn@example.com>");
    expect(email.to).toEqual(["a@example.com", '"B, b" <b@example.com>']);
    expect(email.date).toBe("Wed, 10 Dec 2026 12:00:00 +0100");
    expect(email.text).toBe("Hej\n");
  });

  it("unfolds a header split over two lines", () => {
    const raw = message("Subject: Hello\n World\nContent-Type: text/plain", "x");
    expect(parse(raw).subject).toBe("Hello World");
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
    const email = parse(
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
    const email = parse(raw);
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
    expect(parse(raw).text).toContain("café");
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
    const email = parse(message("Content-Type: multipart/mixed; boundary=X", body));
    expect(email.text).toBe("Body");
    expect(email.attachments).toHaveLength(1);
    const [attachment] = email.attachments;
    expect(attachment?.filename).toBe("report.pdf");
    expect(attachment?.contentType).toBe("application/pdf");
    expect(attachment?.size).toBe(9);
  });

  it("reads an RFC 2231 filename", () => {
    const email = attachmentNamed("attachment; filename*=utf-8''r%C3%A9sum%C3%A9.pdf");
    expect(email.attachments[0]?.filename).toBe("résumé.pdf");
  });

  it("decodes a percent-encoded filename in the charset it names", () => {
    const email = attachmentNamed("attachment; filename*=iso-8859-1''caf%E9.pdf");
    expect(email.attachments[0]?.filename).toBe("café.pdf");
  });

  it("joins a filename split over RFC 2231 continuation segments", () => {
    const email = attachmentNamed(
      "attachment; filename*0*=utf-8''r%C3%A9sum%C3%A9-; filename*1*=2026.pdf",
    );
    expect(email.attachments[0]?.filename).toBe("résumé-2026.pdf");
  });

  it("joins segments that split one character", () => {
    const email = attachmentNamed(
      "attachment; filename*0*=utf-8''r%C3; filename*1*=%A9sum%C3%A9.pdf",
    );
    expect(email.attachments[0]?.filename).toBe("résumé.pdf");
  });

  it("joins continuation segments that are not percent-encoded", () => {
    const email = attachmentNamed(
      'attachment; filename*0="quarterly-"; filename*1="report.pdf"',
    );
    expect(email.attachments[0]?.filename).toBe("quarterly-report.pdf");
  });

  it("strips a bidi override that would disguise the extension", () => {
    const email = attachmentNamed('attachment; filename="invoice\u202Efdp.exe"');
    expect(email.attachments[0]?.filename).toBe("invoicefdp.exe");
  });

  it("keeps only the last segment of a filename that points somewhere else", () => {
    const email = attachmentNamed('attachment; filename="../../etc/passwd"');
    expect(email.attachments[0]?.filename).toBe("passwd");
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
    const email = parse(message('Content-Type: multipart/related; boundary="R"', body));
    expect(email.attachments).toEqual([]);
    expect(email.inlineImages.size).toBe(1);
    const html = replaceCidUrls(email.html ?? "", email.inlineImages);
    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  });

  it("decodes an 8bit body by the charset it declares, not as UTF-8", () => {
    const raw = message(
      [
        "Content-Type: text/plain; charset=iso-8859-1",
        "Content-Transfer-Encoding: 8bit",
      ].join("\r\n"),
      "Le caf\u00E9 \u00E9tait plein.",
    );
    expect(parse(raw).text).toContain("Le café était plein.");
  });

  it("joins an encoded word that a client split inside a character", () => {
    // 日本語のメール, split after the fourth byte so each word holds part of
    // one character.
    const raw = message(
      "Subject: =?UTF-8?B?5pel5g==?= =?UTF-8?B?nKzoqp7jga7jg6Hjg7zjg6s=?=",
      "",
    );
    expect(parse(raw).subject).toBe("日本語のメール");
  });

  it("decodes a header that carries raw UTF-8 instead of an encoded word", () => {
    // Plenty of clients ignore RFC 2047 and send the text as it is. Reading
    // those bytes as latin-1 would show "Hej dÃ¤r" and "rÃ¤ksmÃ¶rgÃ¥s.pdf".
    const body = [
      "--X",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Body",
      "--X",
      "Content-Type: application/pdf",
      'Content-Disposition: attachment; filename="räksmörgås.pdf"',
      "",
      "x",
      "--X--",
      "",
    ].join("\r\n");
    const raw = new TextEncoder().encode(
      message(
        ["From: Jörn <jorn@example.com>", "Subject: Hej där", "Content-Type: multipart/mixed; boundary=X"].join(
          "\r\n",
        ),
        body,
      ),
    );
    const email = parseEmail(raw);
    expect(email.subject).toBe("Hej där");
    expect(email.from).toBe("Jörn <jorn@example.com>");
    expect(email.attachments[0]?.filename).toBe("räksmörgås.pdf");
  });

  it("reads a windows-1252 header as text rather than as broken UTF-8", () => {
    // "Café crème" as an older client would send it: one byte per character.
    const raw = fileBytes(message("Subject: Caf\u00E9 cr\u00E8me", ""));
    expect(parseEmail(raw).subject).toBe("Café crème");
  });

  it("offers a Content-ID image as an attachment when the body never uses it", () => {
    const body = [
      "--R",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>Look at the view</p>",
      "--R",
      "Content-Type: image/jpeg",
      'Content-Disposition: inline; filename="view.jpg"',
      "Content-ID: <photo1>",
      "Content-Transfer-Encoding: base64",
      "",
      "/9j/4AAQSkZJRg==",
      "--R--",
      "",
    ].join("\r\n");
    const email = parse(message('Content-Type: multipart/related; boundary="R"', body));
    expect(email.attachments.map((entry) => entry.filename)).toEqual(["view.jpg"]);
    expect(email.inlineImages.size).toBe(1);
  });

  it("returns an empty message instead of throwing on junk", () => {
    const email = parse("not a message at all");
    expect(email.subject).toBe("");
    expect(email.html).toBeUndefined();
    expect(email.text).toBe("");
    expect(email.attachments).toEqual([]);
  });
});

describe("sanitizeEmailHtml", () => {
  it("drops frames, plugins and forms as well as scripts", () => {
    const html = [
      '<iframe src="https://example.com/x"></iframe>',
      '<object data="https://example.com/y"></object>',
      '<embed src="https://example.com/z">',
      '<form action="https://example.com/post"><input name="a">Keep me</form>',
    ].join("\n");
    const cleaned = sanitizeEmailHtml(html);
    for (const tag of ["<iframe", "<object", "<embed", "<form"]) {
      expect(cleaned).not.toContain(tag);
    }
    expect(cleaned).toContain("Keep me");
  });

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
