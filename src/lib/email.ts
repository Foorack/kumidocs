/**
 * Reads an .eml file: just enough MIME to show a message the way a mail client
 * does. The raw message lives in git, so the parser never touches the network;
 * decoding is local and keeps the original text where it can.
 *
 * The message arrives as bytes, never as a string. Mail predates UTF-8 and is
 * routinely 7bit, 8bit or in some other charset, so turning the file into text
 * before parsing would replace bytes the parts below are supposed to decode
 * themselves. The parser works on a binary string (one code unit per byte) so
 * the structure splits cheaply while every byte stays exact.
 */

interface EmailAttachment {
  contentType: string;
  data: Uint8Array;
  filename: string;
  size: number;
}

interface InlineImage {
  contentType: string;
  data: Uint8Array;
}

interface ParsedEmail {
  attachments: EmailAttachment[];
  cc: string[];
  date: string;
  from: string;
  html: string | undefined;
  inlineImages: Map<string, InlineImage>;
  subject: string;
  text: string | undefined;
  to: string[];
}

interface MimePart {
  children: MimePart[] | undefined;
  contentId: string | undefined;
  contentType: string;
  disposition: string;
  dispositionParams: Record<string, string>;
  encoding: string;
  headers: Record<string, string>;
  params: Record<string, string>;
  raw: string;
}

/** One code unit per byte, so a message can be split and searched as text. */
function bytesToBinaryString(bytes: Uint8Array): string {
  const CHUNK = 0x20_00;
  let out = "";
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    out += String.fromCodePoint(...bytes.subarray(offset, offset + CHUNK));
  }
  return out;
}

/** The inverse: a binary string back to the bytes it stands for. */
function binaryStringToBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.codePointAt(index) ?? 0;
  }
  return bytes;
}

/** RFC 2047 encoded word, e.g. =?UTF-8?B?SGVsbG8=?= */
const ENCODED_WORD = /[=]\?(?<charset>[^?\s]+)\?(?<encoding>[BbQq])\?(?<text>[^?\s]*)\?=/gu;

/** Split a header block into unfolded, lowercased header values. */
function parseHeaders(block: string): Record<string, string> {
  const headers: Record<string, string> = {};
  let lastKey: string | undefined;
  for (const line of block.split("\n")) {
    if (line === "") {
      continue;
    }
    // A folded continuation starts with whitespace and belongs to the header above it.
    if ((line.startsWith(" ") || line.startsWith("\t")) && lastKey !== undefined) {
      headers[lastKey] = `${headers[lastKey] ?? ""} ${line.trim()}`.trim();
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      continue;
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    headers[key] = line.slice(colon + 1).trim();
    lastKey = key;
  }
  return headers;
}

/** Split on semicolons that are not inside a quoted string. */
function splitOutsideQuotes(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (const character of value) {
    if (character === '"') {
      quoted = !quoted;
    }
    if (character === ";" && !quoted) {
      parts.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  parts.push(current);
  return parts;
}

/** Parameters of a structured header, e.g. `text/html; charset="utf-8"`. */
function parseParams(value: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const part of splitOutsideQuotes(value).slice(1)) {
    const equals = part.indexOf("=");
    if (equals === -1) {
      continue;
    }
    const key = part.slice(0, equals).trim().toLowerCase();
    let entry = part.slice(equals + 1).trim();
    if (entry.startsWith('"') && entry.endsWith('"') && entry.length >= 2) {
      entry = entry.slice(1, -1);
    }
    params[key] = entry;
  }
  return params;
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });
const LEGACY_TEXT = new TextDecoder("windows-1252");

const PERCENT = /%(?<high>[0-9A-Fa-f]{2})/gu;

/**
 * The bytes a RFC 2231 percent-encoded stretch stands for. Each `%XX` is one
 * byte, whatever its value: `%E9` is the single byte of a latin-1 `é` and the
 * start of nothing, so the charset has to decode it afterwards rather than
 * UTF-8 decoding the text here. Anything not escaped is its own UTF-8 bytes,
 * and a malformed escape is kept as it reads.
 */
function percentBytes(value: string): Uint8Array {
  const out: number[] = [];
  const pushLiteral = (text: string): void => {
    if (text !== "") {
      out.push(...new TextEncoder().encode(text));
    }
  };
  let last = 0;
  for (const match of value.matchAll(PERCENT)) {
    pushLiteral(value.slice(last, match.index));
    out.push(Number.parseInt(match.groups?.high ?? "00", 16));
    last = match.index + match[0].length;
  }
  pushLiteral(value.slice(last));
  return Uint8Array.from(out);
}

/** Decode bytes RFC 2231 named a charset for, guessing when it names none or
 *  names one this runtime does not know. */
function decodeCharsetText(bytes: Uint8Array, charset: string | undefined): string {
  const name = (charset ?? "").trim().toLowerCase();
  if (name !== "") {
    try {
      return new TextDecoder(name).decode(bytes);
    } catch {
      // An unusable charset name falls through to the guess below.
    }
  }
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    return LEGACY_TEXT.decode(bytes);
  }
}

/** RFC 2231 extended parameter, e.g. `utf-8''r%C3%A9sum%C3%A9.pdf`. */
function decodeExtendedValue(value: string): string {
  const match = /^(?<charset>[^']*)'[^']*'(?<value>.*)$/u.exec(value);
  if (match?.groups === undefined) {
    // No charset section, so it is a client doing half the job. The escapes are
    // still escapes, and the bytes still have to be decoded.
    return decodeCharsetText(percentBytes(value), undefined);
  }
  return decodeCharsetText(percentBytes(match.groups.value ?? ""), match.groups.charset);
}

function splitHeadBody(raw: string): [string, string] {
  const text = raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const blank = text.indexOf("\n\n");
  return blank === -1 ? [text, ""] : [text.slice(0, blank), text.slice(blank + 2)];
}

/** The parts of a multipart body, without the preamble and the epilogue. */
function splitMultipart(body: string, boundary: string): string[] {
  const marker = `--${boundary}`;
  const parts: string[] = [];
  let current: string[] | undefined;
  for (const line of body.split("\n")) {
    const trimmed = line.trimEnd();
    if (trimmed === marker || trimmed === `${marker}--`) {
      if (current !== undefined) {
        parts.push(current.join("\n"));
      }
      if (trimmed === `${marker}--`) {
        return parts;
      }
      current = [];
      continue;
    }
    if (current !== undefined) {
      current.push(line);
    }
  }
  // An unterminated boundary is malformed mail, not an empty message.
  if (current !== undefined) {
    parts.push(current.join("\n"));
  }
  return parts;
}

function parsePart(text: string): MimePart {
  const [head, body] = splitHeadBody(text);
  const headers = parseHeaders(head);

  const contentTypeValue = headers["content-type"] ?? "text/plain";
  const params = parseParams(contentTypeValue);
  const contentType = (contentTypeValue.split(";")[0] ?? "").trim().toLowerCase() || "text/plain";

  const dispositionValue = headers["content-disposition"] ?? "";
  const dispositionParams = parseParams(dispositionValue);
  const disposition = (dispositionValue.split(";")[0] ?? "").trim().toLowerCase();

  const boundary = params.boundary;
  const children =
    contentType.startsWith("multipart/") && boundary !== undefined && boundary !== ""
      ? splitMultipart(body, boundary).map((part) => parsePart(part))
      : undefined;

  const contentId = (headers["content-id"] ?? "").trim().replace(/^</u, "").replace(/>$/u, "");

  return {
    children,
    contentId: contentId === "" ? undefined : contentId,
    contentType,
    disposition,
    dispositionParams,
    encoding: (headers["content-transfer-encoding"] ?? "").trim().toLowerCase(),
    headers,
    params,
    raw: body,
  };
}

function base64ToBytes(input: string): Uint8Array {
  const clean = input.replaceAll(/[^A-Za-z0-9+/=]/gu, "");
  const padding = (4 - (clean.length % 4)) % 4;
  let binary: string;
  try {
    binary = atob(clean + "=".repeat(padding));
  } catch {
    return new Uint8Array();
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.codePointAt(index) ?? 0;
  }
  return bytes;
}

/** Quoted-printable to bytes: `=XX` is a byte, `=` at end of line is a soft break. */
function quotedPrintableToBytes(input: string): Uint8Array {
  const text = input.replaceAll("=\n", "");
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "=") {
      const hex = text.slice(index + 1, index + 3);
      if (/^[0-9A-Fa-f]{2}$/u.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        index += 2;
        continue;
      }
    }
    bytes.push(text.codePointAt(index) ?? 0);
  }
  return new Uint8Array(bytes);
}

function decodeTransfer(part: MimePart): Uint8Array {
  if (part.encoding === "base64") {
    return base64ToBytes(part.raw);
  }
  if (part.encoding === "quoted-printable") {
    return quotedPrintableToBytes(part.raw);
  }
  // 7bit and 8bit are the bytes as they sit in the file, one code unit each.
  // The structure pass normalises CRLF to LF, so a line ending inside a part
  // arrives as LF. That is harmless for text, and mail carrying binary data
  // has to use base64 or quoted-printable anyway.
  return binaryStringToBytes(part.raw);
}

function decodeText(bytes: Uint8Array, charset: string | undefined): string {
  if (charset === undefined || charset === "") {
    return new TextDecoder().decode(bytes);
  }
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/**
 * Decode a stretch of header text that carries no encoded words. RFC 2047 says
 * non-ASCII belongs in an encoded word, and plenty of clients ignore that and
 * send raw UTF-8, while older ones send windows-1252. Valid UTF-8 is taken as
 * UTF-8, and anything else as the legacy charset, so neither turns into
 * replacement characters.
 */
function decodeRawText(binary: string): string {
  const bytes = binaryStringToBytes(binary);
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    return LEGACY_TEXT.decode(bytes);
  }
}

const BLANK = /^\s*$/u;

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** The bytes one encoded word stands for. */
function wordBytes(text: string, encoding: string): Uint8Array {
  if (encoding === "B") {
    return base64ToBytes(text);
  }
  return quotedPrintableToBytes(text.replaceAll("_", " "));
}

/** One run of adjacent encoded words: the bytes they stand for, and its end. */
interface EncodedRun {
  bytes: Uint8Array;
  charset: string;
  end: number;
  next: number;
}

function encodedRun(
  value: string,
  words: RegExpMatchArray[],
  index: number,
): EncodedRun | undefined {
  const first = words[index];
  if (first?.groups === undefined) {
    return undefined;
  }
  const charset = first.groups.charset ?? "";
  const encoding = (first.groups.encoding ?? "").toUpperCase();
  const chunks = [wordBytes(first.groups.text ?? "", encoding)];
  let end = (first.index ?? 0) + first[0].length;
  let next = index + 1;
  while (next < words.length) {
    const candidate = words[next];
    if (candidate?.groups === undefined) {
      break;
    }
    // Anything but whitespace between two words ends the run.
    if (!BLANK.test(value.slice(end, candidate.index ?? end))) {
      break;
    }
    if ((candidate.groups.charset ?? "").toLowerCase() !== charset.toLowerCase()) {
      break;
    }
    if ((candidate.groups.encoding ?? "").toUpperCase() !== encoding) {
      break;
    }
    chunks.push(wordBytes(candidate.groups.text ?? "", encoding));
    end = (candidate.index ?? end) + candidate[0].length;
    next += 1;
  }
  return { bytes: concatBytes(chunks), charset, end, next };
}

/**
 * Decode a header value, and decode adjacent encoded words as one run. The
 * whitespace between them is not part of the message (RFC 2047 section 6.2),
 * and a client that splits a multi-byte character across two words leaves each
 * word holding half of it, so the run is decoded from its joined bytes rather
 * than word by word.
 */
function decodeWords(value: string): string {
  const words = [...value.matchAll(ENCODED_WORD)];
  if (words.length === 0) {
    return decodeRawText(value);
  }
  const out: string[] = [];
  let cursor = 0;
  let index = 0;
  while (index < words.length) {
    const run = encodedRun(value, words, index);
    if (run === undefined) {
      index += 1;
      continue;
    }
    const start = words[index]?.index ?? 0;
    out.push(decodeRawText(value.slice(cursor, start)));
    const decoded = decodeText(run.bytes, run.charset);
    out.push(decoded === "" ? value.slice(start, run.end) : decoded);
    cursor = run.end;
    index = run.next;
  }
  out.push(decodeRawText(value.slice(cursor)));
  return out.join("");
}

function splitAddresses(value: string): string[] {
  if (value.trim() === "") {
    return [];
  }
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const character of value) {
    if (character === '"') {
      quoted = !quoted;
    }
    if (character === "," && !quoted) {
      out.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  out.push(current);
  return out
    .map((address) => decodeWords(address).replaceAll(/\s+/gu, " ").trim())
    .filter((address) => address !== "");
}

/**
 * RFC 2231 continuation, e.g. `filename*0*=utf-8''r%C3%A9; filename*1*=sum%C3%A9.pdf`.
 * Older clients split a long name over numbered segments, and only the first
 * one carries the charset and language. A split can fall in the middle of a
 * percent escape or of a multi-byte character, so the segments are joined as
 * bytes and decoded once at the end.
 */
function continuationName(params: Record<string, string>, base: string): string | undefined {
  const chunks: Uint8Array[] = [];
  let charset: string | undefined;
  for (let index = 0; ; index += 1) {
    const key = `${base}*${String(index)}`;
    const encoded = params[`${key}*`];
    const literal = params[key];
    if (encoded === undefined && literal === undefined) {
      break;
    }
    let value = encoded ?? literal ?? "";
    if (index === 0 && encoded !== undefined) {
      const match = /^(?<charset>[^']*)'[^']*'(?<rest>.*)$/u.exec(value);
      if (match?.groups !== undefined) {
        charset = match.groups.charset;
        value = match.groups.rest ?? "";
      }
    }
    chunks.push(encoded === undefined ? new TextEncoder().encode(value) : percentBytes(value));
  }
  if (chunks.length === 0) {
    return undefined;
  }
  return decodeCharsetText(concatBytes(chunks), charset);
}

function filenameOf(part: MimePart): string | undefined {
  const continued =
    continuationName(part.dispositionParams, "filename") ?? continuationName(part.params, "name");
  if (continued !== undefined) {
    return continued;
  }
  const extended = part.dispositionParams["filename*"] ?? part.params["filename*"];
  if (extended !== undefined) {
    return decodeExtendedValue(extended);
  }
  const plain = part.dispositionParams.filename ?? part.params.name;
  if (plain === undefined || plain.trim() === "") {
    return undefined;
  }
  return decodeWords(plain).trim();
}

function defaultFilename(part: MimePart): string {
  if (part.contentType === "message/rfc822") {
    return "message.eml";
  }
  const subtype = part.contentType.split("/")[1];
  return subtype === undefined || subtype === "" ? "attachment" : `attachment.${subtype}`;
}

/**
 * A name out of a message is not trusted as a path, as visible text, or as the
 * extension it appears to have. Control characters go, so do the bidi controls
 * and other invisible format characters, because `invoice\u202Efdp.exe` reads
 * as `invoice…pdf` on the button while the file written is an `.exe`. Only the
 * last path segment survives, and the cleaned name is the one shown and the one
 * saved, never two versions of it.
 */
// oxlint-disable-next-line no-control-regex -- the control characters are the point of the set
const UNPRINTABLE = /[\u0000-\u001F\u007F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;

function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/u).pop() ?? "";
  const trimmed = base.replaceAll(UNPRINTABLE, "").trim();
  return trimmed === "" ? "attachment" : trimmed;
}

function normaliseContentId(value: string): string {
  const trimmed = value.trim().replace(/^</u, "").replace(/>$/u, "");
  try {
    return decodeURIComponent(trimmed).toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

interface Collected {
  attachments: EmailAttachment[];
  html: string | undefined;
  inlineImages: Map<string, InlineImage>;
  /** Inline parts that also carry a filename. Offered as attachments when the
   *  body never points at them, so a photo with a Content-ID and no `cid:`
   *  reference is still downloadable. */
  spareInline: { attachment: EmailAttachment; contentId: string }[];
  text: string | undefined;
}

function toAttachment(
  part: MimePart,
  filename: string | undefined,
  data: Uint8Array,
): EmailAttachment {
  return {
    contentType: part.contentType === "" ? "application/octet-stream" : part.contentType,
    data,
    filename: cleanFilename(filename ?? defaultFilename(part)),
    size: data.length,
  };
}

function collect(part: MimePart, out: Collected): void {
  if (part.contentType.startsWith("multipart/")) {
    for (const child of part.children ?? []) {
      collect(child, out);
    }
    return;
  }

  const filename = filenameOf(part);
  const data = decodeTransfer(part);

  // A Content-ID on an image means the body may point at it with `cid:`, so it
  // belongs inline. It is only *not* an attachment if the body uses it: Gmail
  // puts a Content-ID on ordinary photos too, and those would otherwise
  // vanish from a message with no `cid:` reference at all.
  if (part.contentId !== undefined && part.contentType.startsWith("image/")) {
    const contentId = normaliseContentId(part.contentId);
    out.inlineImages.set(contentId, {
      contentType: part.contentType,
      data,
    });
    if (filename !== undefined) {
      out.spareInline.push({ attachment: toAttachment(part, filename, data), contentId });
    }
    return;
  }

  if (part.disposition === "attachment" || filename !== undefined || part.contentId !== undefined) {
    out.attachments.push(toAttachment(part, filename, data));
    return;
  }

  if (part.contentType === "text/html" && out.html === undefined) {
    out.html = decodeText(data, part.params.charset);
    return;
  }

  if (part.contentType === "text/plain" && out.text === undefined) {
    out.text = decodeText(data, part.params.charset);
    return;
  }

  // Anything else with a body is worth offering, so nothing is silently lost.
  if (part.raw.trim() !== "") {
    out.attachments.push(toAttachment(part, filename, data));
  }
}

/** Every Content-ID the body actually points at, normalised the same way. */
function cidReferences(html: string): Set<string> {
  const ids = new Set<string>();
  for (const match of html.matchAll(/\bcid:(?<cid>[^"'\s>)]+)/giu)) {
    ids.add(normaliseContentId(match.groups?.cid ?? ""));
  }
  return ids;
}

function parseEmail(bytes: Uint8Array): ParsedEmail {
  const root = parsePart(bytesToBinaryString(bytes));
  const out: Collected = {
    attachments: [],
    html: undefined,
    inlineImages: new Map(),
    spareInline: [],
    text: undefined,
  };
  collect(root, out);
  const referenced = out.html === undefined ? new Set<string>() : cidReferences(out.html);
  return {
    attachments: [
      ...out.attachments,
      ...out.spareInline
        .filter((entry) => !referenced.has(entry.contentId))
        .map((entry) => entry.attachment),
    ],
    cc: splitAddresses(root.headers.cc ?? ""),
    date: decodeWords(root.headers.date ?? ""),
    from: decodeWords(root.headers.from ?? ""),
    html: out.html,
    inlineImages: out.inlineImages,
    subject: decodeWords(root.headers.subject ?? ""),
    text: out.text,
    to: splitAddresses(root.headers.to ?? ""),
  };
}

function bytesToBase64(data: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x80_00;
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    binary += String.fromCodePoint(...data.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function toDataUrl(contentType: string, data: Uint8Array): string {
  return `data:${contentType === "" ? "application/octet-stream" : contentType};base64,${bytesToBase64(data)}`;
}

/** Point `cid:` references at the inline images carried by the message. */
function replaceCidUrls(html: string, images: Map<string, InlineImage>): string {
  if (images.size === 0) {
    return html;
  }
  const lookup = (cid: string): string | undefined => {
    const image = images.get(normaliseContentId(cid));
    return image === undefined ? undefined : toDataUrl(image.contentType, image.data);
  };
  return html
    .replaceAll(
      /(?<prefix>\bsrc\s*=\s*["']?)cid:(?<cid>[^"'\s>]+)/giu,
      (match, prefix: string, cid: string) => {
        const url = lookup(cid);
        return url === undefined ? match : `${prefix}${url}`;
      },
    )
    .replaceAll(/url\(\s*["']?cid:(?<cid>[^"')]+)["']?\s*\)/giu, (match, cid: string) => {
      const url = lookup(cid);
      return url === undefined ? match : `url("${url}")`;
    });
}

/**
 * Drop the parts of a message that a sandbox already blocks, so the iframe is
 * not the only thing standing between a Word-generated mail and the page.
 */
function sanitizeEmailHtml(html: string): string {
  return (
    html
      .replaceAll(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, "")
      .replaceAll(/<script\b[^>]*\/?>/giu, "")
      // Frames, plugins and forms are blocked by the frame's policy too. Removing
      // them here means a mail cannot depend on that policy being applied right.
      .replaceAll(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/giu, "")
      .replaceAll(/<iframe\b[^>]*\/?>/giu, "")
      .replaceAll(/<object\b[^>]*>[\s\S]*?<\/object\s*>/giu, "")
      .replaceAll(/<object\b[^>]*\/?>/giu, "")
      .replaceAll(/<embed\b[^>]*\/?>/giu, "")
      // The tags go, not what a person would see inside them.
      .replaceAll(/<\/?form\b[^>]*>/giu, "")
      .replaceAll(/<base\b[^>]*>/giu, "")
      .replaceAll(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/giu, "")
      .replaceAll(/(?<prefix>\shref\s*=\s*["'])javascript:[^"']*/giu, "$<prefix>#")
      .replaceAll(/\son[a-z]+\s*=\s*"[^"]*"/giu, "")
      .replaceAll(/\son[a-z]+\s*=\s*'[^']*'/giu, "")
      .replaceAll(/\son[a-z]+\s*=\s*[^\s>]+/giu, "")
  );
}

export type { EmailAttachment, InlineImage, ParsedEmail };
export { parseEmail, replaceCidUrls, sanitizeEmailHtml, toDataUrl };
