import { useEffect, useMemo, useRef, useState } from "react";
import { Paperclip } from "lucide-react";
import type { EmailAttachment } from "@/lib/email";
import { parseEmail, replaceCidUrls, sanitizeEmailHtml } from "@/lib/email";
import { getFileBytes } from "@/lib/api";

/**
 * View an .eml file the way a mail client does: the header block, the body in
 * a sandboxed frame, then the attachments. Email HTML is untrusted, so it runs
 * with no scripts, no same-origin access and a policy that only allows the
 * images the message carries. Remote images stay blocked until asked for.
 */
function bodyDocument(html: string, allowRemoteImages: boolean): string {
  const images = allowRemoteImages ? "img-src data: https:;" : "img-src data:;";
  const policy = [
    "default-src 'none'",
    images,
    "style-src 'unsafe-inline'",
    "font-src data:",
    "frame-src 'none'",
    "form-action 'none'",
  ].join("; ");
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<base target="_blank">
<style>
  html { color-scheme: light; }
  body { margin: 0; padding: 16px; background: #fff; color: #1f2328;
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    overflow-wrap: anywhere; }
  img { max-width: 100%; height: auto; }
  table { max-width: 100%; }
  a { color: #0969da; }
</style>
</head>
<body>${html}</body>
</html>`;
}

const REMOTE_IMAGE = /\b(?:src|background)\s*=\s*["']?https?:|url\(\s*["']?https?:/iu;

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** A filename from a message is not trusted as a path or as clean text. */
function safeFilename(name: string): string {
  const base = name.split(/[\\/]/u).pop() ?? "";
  // Control characters have no place in a filename. Splitting on code points
  // keeps any non-ASCII name whole rather than breaking it apart.
  let cleaned = "";
  for (const character of base) {
    const code = character.codePointAt(0) ?? 0;
    // 31 is the last control character, 127 is delete.
    if (code > 31 && code !== 127) {
      cleaned += character;
    }
  }
  const trimmed = cleaned.trim();
  return trimmed === "" ? "attachment" : trimmed;
}

function downloadAttachment(attachment: EmailAttachment): void {
  const blob = new Blob([new Uint8Array(attachment.data)], {
    type: attachment.contentType,
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.download = safeFilename(attachment.filename);
  link.href = url;
  link.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}

function Field({ label, values }: { label: string; values: string[] }): JSX.Element | undefined {
  if (values.length === 0) {
    return undefined;
  }
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="break-words">{values.join(", ")}</dd>
    </>
  );
}

export default function EmailViewer({
  path,
  revision,
}: {
  path: string;
  /** The page's text as the last load read it. Only a change signal: the bytes
   *  are fetched again when it changes, so a message edited in the repository
   *  shows its new content instead of the copy loaded on first render. */
  revision: string;
}): JSX.Element {
  const [raw, setRaw] = useState<Uint8Array | undefined>();
  const [failed, setFailed] = useState(false);
  const [remoteImages, setRemoteImages] = useState(false);
  // Only the newest load may set state, so a slow fetch cannot replace the
  // message the reader has already moved on from.
  const loads = useRef(0);

  // The message is fetched as bytes and parsed here, because only the file
  // itself knows what charset each of its parts is in.
  useEffect(() => {
    const ticket = loads.current + 1;
    loads.current = ticket;
    setRaw(undefined);
    setFailed(false);
    setRemoteImages(false);
    void (async (): Promise<void> => {
      try {
        const bytes = await getFileBytes(path);
        if (loads.current === ticket) {
          setRaw(bytes);
        }
      } catch {
        if (loads.current === ticket) {
          setFailed(true);
        }
      }
    })();
  }, [path, revision]);

  const email = useMemo(() => (raw === undefined ? undefined : parseEmail(raw)), [raw]);

  const body = useMemo(() => {
    if (email?.html === undefined) {
      return undefined;
    }
    const html = sanitizeEmailHtml(replaceCidUrls(email.html, email.inlineImages));
    return bodyDocument(html, remoteImages);
  }, [email, remoteImages]);

  if (failed) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-sm text-muted-foreground">
        This message could not be loaded.
      </div>
    );
  }

  if (email === undefined) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Loading…
      </div>
    );
  }

  const hasRemoteImages = email.html !== undefined && REMOTE_IMAGE.test(email.html);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <div className="shrink-0 border-b border-border px-6 py-4">
        <h2 className="text-lg font-bold break-words">
          {email.subject === "" ? "(no subject)" : email.subject}
        </h2>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <Field label="From" values={email.from === "" ? [] : [email.from]} />
          <Field label="To" values={email.to} />
          <Field label="Cc" values={email.cc} />
          <Field label="Date" values={email.date === "" ? [] : [email.date]} />
        </dl>
      </div>

      {hasRemoteImages && !remoteImages && (
        <div className="flex shrink-0 items-center gap-3 border-b border-border bg-muted/50 px-6 py-2 text-xs">
          <span className="text-muted-foreground">Remote images are blocked.</span>
          <button
            type="button"
            className="rounded border border-border px-2 py-0.5 hover:bg-accent"
            onClick={() => {
              setRemoteImages(true);
            }}
          >
            Load images
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 bg-white">
        {body === undefined ? (
          <div className="h-full overflow-auto px-6 py-4 text-sm whitespace-pre-wrap break-words">
            {email.text === undefined || email.text === ""
              ? "This message has no readable body."
              : email.text}
          </div>
        ) : (
          <iframe
            className="h-full w-full border-0"
            referrerPolicy="no-referrer"
            sandbox="allow-popups allow-popups-to-escape-sandbox"
            srcDoc={body}
            title="Email body"
          />
        )}
      </div>

      {email.attachments.length > 0 && (
        <div className="shrink-0 border-t border-border px-6 py-3">
          <div className="text-xs text-muted-foreground">
            {email.attachments.length === 1 ? "Attachment" : "Attachments"}
          </div>
          <ul className="mt-1 flex flex-wrap gap-2">
            {email.attachments.map((attachment, index) => (
              <li key={`${attachment.filename}-${String(index)}`}>
                <button
                  type="button"
                  className="flex items-center gap-1.5 rounded border border-border px-2 py-1 text-xs hover:bg-accent"
                  onClick={() => {
                    downloadAttachment(attachment);
                  }}
                  title={`Download ${attachment.filename}`}
                >
                  <Paperclip className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{attachment.filename}</span>
                  <span className="text-muted-foreground">{formatSize(attachment.size)}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
