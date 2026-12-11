import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Download } from "lucide-react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { getFileBytes } from "@/lib/api";

/**
 * pdf.js parses off the main thread, so it needs its worker as a module the
 * browser can fetch from our own origin. scripts/build.ts copies it into the
 * public directory, named after the pdf.js version it came from.
 */
const workerFile = (version: string): string => `pdf.worker.${version}.mjs`;

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.25;
/** A4 is the shape most documents are, so it is the one reserved before a page
 *  has told us its own. */
const DEFAULT_RATIO = 297 / 210;
/** Render a page once it is this far outside the viewport, so the next one is
 *  already sharp by the time it is scrolled to. */
const RENDER_MARGIN = "800px";

interface Loaded {
  doc: PDFDocumentProxy;
  pageCount: number;
  bytes: Uint8Array;
}

function PdfPage({
  doc,
  pageNumber,
  width,
}: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  width: number;
}): JSX.Element {
  const holderRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [ratio, setRatio] = useState(DEFAULT_RATIO);
  const [near, setNear] = useState(false);
  // Only the newest pass may set state, so a slow page cannot replace the one
  // the reader has already scrolled past.
  const passes = useRef(0);
  const renders = useRef(0);

  // Reserve the page's own shape before it has rendered, so the scroll
  // position does not jump when the canvas arrives.
  useEffect(() => {
    const pass = passes.current + 1;
    passes.current = pass;
    void (async (): Promise<void> => {
      const page = await doc.getPage(pageNumber);
      if (passes.current === pass) {
        const base = page.getViewport({ scale: 1 });
        setRatio(base.height / base.width);
      }
    })();
    return (): void => {
      passes.current += 1;
    };
  }, [doc, pageNumber]);

  useEffect(() => {
    const holder = holderRef.current;
    if (holder === null) {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setNear(true);
          }
        }
      },
      { rootMargin: RENDER_MARGIN },
    );
    observer.observe(holder);
    return (): void => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!near || width === 0) {
      return undefined;
    }
    const pass = renders.current + 1;
    renders.current = pass;
    let task: RenderTask | undefined;
    void (async (): Promise<void> => {
      try {
        const page = await doc.getPage(pageNumber);
        const canvas = canvasRef.current;
        if (renders.current !== pass || canvas === null) {
          return;
        }
        const base = page.getViewport({ scale: 1 });
        // Render at physical pixels so the text is sharp on a high-density
        // screen, then size the element in CSS pixels.
        const density = Math.min(window.devicePixelRatio || 1, 3);
        const viewport = page.getViewport({ scale: (width / base.width) * density });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${String(Math.round(width))}px`;
        canvas.style.height = `${String(Math.round(width / (base.width / base.height)))}px`;
        task = page.render({ canvas, viewport });
        await task.promise;
      } catch {
        // A cancelled render rejects with RenderingCancelledException, which is
        // the normal way a zoom or a scroll interrupts the previous frame.
      }
    })();
    return (): void => {
      renders.current += 1;
      task?.cancel();
    };
  }, [doc, pageNumber, width, near]);

  return (
    <div
      ref={holderRef}
      className="mx-auto w-fit shadow-md"
      style={{ aspectRatio: `1 / ${String(ratio)}` }}
    >
      <canvas ref={canvasRef} aria-label={`Page ${String(pageNumber)}`} role="img" />
    </div>
  );
}

export default function PdfViewer({
  path,
  revision,
}: {
  path: string;
  /** The page's text as the last load read it. Only a change signal: the
   *  document is fetched again when the file changes in the repository. */
  revision: string;
}): JSX.Element {
  const [loaded, setLoaded] = useState<Loaded | undefined>();
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Only the newest load may set state, so a slow fetch cannot replace the
  // document the reader has already moved on from.
  const loads = useRef(0);

  useEffect(() => {
    const load = loads.current + 1;
    loads.current = load;
    let task: PDFDocumentLoadingTask | undefined;
    setLoaded(undefined);
    setFailed(false);
    setZoom(1);

    void (async (): Promise<void> => {
      try {
        // The bytes are read here rather than parsed from the page's text: the
        // server hands text files over already decoded, and a PDF is a
        // document, not text.
        const bytes = await getFileBytes(path);
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(
          workerFile(pdfjs.version),
          document.baseURI,
        ).href;
        // getDocument hands the buffer to the worker, so it gets a copy and the
        // original stays whole for the download button.
        task = pdfjs.getDocument({ data: new Uint8Array(bytes) });
        const doc = await task.promise;
        if (loads.current === load) {
          setLoaded({ bytes, doc, pageCount: doc.numPages });
        }
      } catch {
        if (loads.current === load) {
          setFailed(true);
        }
      }
    })();

    return (): void => {
      loads.current += 1;
      // Destroying the loading task tears down the parsed document and its
      // worker, which a reload or a page change would otherwise leave behind.
      void task?.destroy();
    };
  }, [path, revision]);

  // The page width follows the pane, so a window resize re-fits the document
  // instead of cropping it.
  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) {
      return undefined;
    }
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setWidth(entry.contentRect.width);
      }
    });
    observer.observe(element);
    return (): void => {
      observer.disconnect();
    };
  }, []);

  const download = useCallback((): void => {
    if (loaded === undefined) {
      return;
    }
    const url = URL.createObjectURL(
      new Blob([new Uint8Array(loaded.bytes)], { type: "application/pdf" }),
    );
    const link = document.createElement("a");
    link.download = path.split("/").pop() ?? "document.pdf";
    link.href = url;
    link.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 0);
  }, [loaded, path]);

  if (failed) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-sm text-muted-foreground">
        This document could not be opened.
      </div>
    );
  }

  if (loaded === undefined) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Loading document…
      </div>
    );
  }

  // Leave a margin either side, and stop the page growing into a wall of text
  // on a wide monitor.
  const pageWidth = Math.max(240, Math.min(width - 64, 900)) * zoom;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-muted/40">
      <div className="flex shrink-0 items-center justify-end gap-2 border-b border-border bg-background px-4 py-1.5 text-xs">
        <span className="text-muted-foreground">
          {loaded.pageCount === 1 ? "1 page" : `${String(loaded.pageCount)} pages`}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Zoom out"
            className="rounded border border-border p-1 hover:bg-accent disabled:opacity-40"
            disabled={zoom <= MIN_ZOOM}
            onClick={() => {
              setZoom((current) => Math.max(MIN_ZOOM, current - ZOOM_STEP));
            }}
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <span className="w-10 text-center tabular-nums text-muted-foreground">
            {String(Math.round(zoom * 100))}%
          </span>
          <button
            type="button"
            aria-label="Zoom in"
            className="rounded border border-border p-1 hover:bg-accent disabled:opacity-40"
            disabled={zoom >= MAX_ZOOM}
            onClick={() => {
              setZoom((current) => Math.min(MAX_ZOOM, current + ZOOM_STEP));
            }}
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
        </div>
        <button
          type="button"
          className="flex items-center gap-1 rounded border border-border px-2 py-1 hover:bg-accent"
          onClick={download}
        >
          <Download className="h-3.5 w-3.5" />
          Download
        </button>
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto p-8">
        <div className="flex flex-col gap-6">
          {Array.from({ length: loaded.pageCount }, (_, index) => (
            <PdfPage
              key={String(index + 1)}
              doc={loaded.doc}
              pageNumber={index + 1}
              width={pageWidth}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
