import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Minus, Plus } from "lucide-react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { getFileBytes } from "@/lib/api";
import { pdfAssetUrl } from "@/lib/pdf-assets";

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.25;
/** A4 is the shape most documents are, so it is the one reserved before a page
 *  has told us its own. */
const DEFAULT_RATIO = 297 / 210;
/** Render a page once it is this far outside the viewport, so the next one is
 *  already sharp by the time it is scrolled to. */
const RENDER_MARGIN = "800px";
/** Keep a rendered page's pixels while it is this far outside the viewport.
 *  Past that the canvas is released: at 900 CSS px and density 2 a page is
 *  about 18 MB, so a long document would otherwise hold gigabytes. */
const KEEP_MARGIN = "2000px";
/** Safari refuses a canvas above this many pixels (4096 squared) and paints
 *  nothing at all, so a page zoomed past what that allows is drawn at a lower
 *  density rather than dropped. */
const MAX_CANVAS_PIXELS = 16_777_216;

interface Loaded {
  doc: PDFDocumentProxy;
  pageCount: number;
  bytes: Uint8Array;
}

function PdfPage({
  doc,
  pageNumber,
  width,
  root,
}: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  width: number;
  /** The scrolling pane the pages live in, so the observers measure against it
   *  rather than the browser window: a page scrolled out of the pane is out of
   *  view, and the margins are wasted if they are measured against a window
   *  that never moves. */
  root: HTMLDivElement | undefined;
}): JSX.Element {
  const holderRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [ratio, setRatio] = useState(DEFAULT_RATIO);
  const [near, setNear] = useState(false);
  const [kept, setKept] = useState(false);
  // Only the newest pass may set state, so a slow page cannot replace the one
  // the reader has already scrolled past.
  const passes = useRef(0);
  const renders = useRef(0);
  // The page width the canvas currently holds, so a page that scrolls back
  // into range is not drawn a second time for nothing.
  const drawn = useRef(0);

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
    if (holder === null || root === undefined) {
      return undefined;
    }
    // Two margins: one says when to draw a page, the wider one when to let go
    // of its pixels. Keeping them apart means scrolling back over a page you
    // already read does not draw it again.
    const renderer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          setNear(entry.isIntersecting);
        }
      },
      { root, rootMargin: RENDER_MARGIN },
    );
    const keeper = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          setKept(entry.isIntersecting);
        }
      },
      { root, rootMargin: KEEP_MARGIN },
    );
    renderer.observe(holder);
    keeper.observe(holder);
    return (): void => {
      renderer.disconnect();
      keeper.disconnect();
    };
  }, [root]);

  useEffect(() => {
    const surface = canvasRef.current;
    if (!kept) {
      drawn.current = 0;
      if (surface !== null) {
        // Zero the bitmap rather than only clearing it: the element keeps its
        // size from the style, and the allocation goes back.
        surface.width = 0;
        surface.height = 0;
      }
      return undefined;
    }
    if (!near || width === 0 || drawn.current === width) {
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
        // screen, then size the element in CSS pixels. Beyond 2x the extra
        // samples cost memory faster than they add detail, and past what the
        // canvas can hold the density drops instead: a page at 300% on a wide
        // window is 41 million pixels, which Safari will not paint.
        const cssHeight = width * (base.height / base.width);
        const room = Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, width * cssHeight));
        const density = Math.max(0.25, Math.min(window.devicePixelRatio || 1, 2, room));
        const viewport = page.getViewport({ scale: (width / base.width) * density });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        task = page.render({ canvas, viewport });
        await task.promise;
        drawn.current = width;
      } catch {
        // A cancelled render rejects with RenderingCancelledException, which is
        // the normal way a zoom or a scroll interrupts the previous frame.
      }
    })();
    return (): void => {
      renders.current += 1;
      task?.cancel();
    };
  }, [doc, pageNumber, width, near, kept]);

  // The holder carries the page's width and shape from the first paint, so the
  // scroll position does not jump when a page is drawn and the canvas never
  // sizes itself to the browser's default 300 px.
  return (
    <div
      ref={holderRef}
      className="mx-auto block shadow-md"
      style={{ aspectRatio: `1 / ${String(ratio)}`, width: `${String(Math.round(width))}px` }}
    >
      <canvas
        ref={canvasRef}
        className="block h-full w-full"
        aria-label={`Page ${String(pageNumber)}`}
        role="img"
      />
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
  const [pane, setPane] = useState<HTMLDivElement | undefined>();
  /** The padded box the pages sit in. Its content box is how wide a page may
   *  be; the pane's own width includes padding a page must not use. */
  const [stage, setStage] = useState<HTMLDivElement | undefined>();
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
        // pdf.js parses off the main thread and pulls its own parts over the
        // network, so it needs the directory scripts/build.ts wrote. Without
        // the CMaps a document whose CJK font is not embedded renders blank,
        // and without the wasm decoders a JPX or JBIG2 scan does the same.
        const assetUrl = pdfAssetUrl(pdfjs.version);
        pdfjs.GlobalWorkerOptions.workerSrc = `${assetUrl}pdf.worker.mjs`;
        // getDocument hands the buffer to the worker, so it gets a copy and the
        // original stays whole for the download button.
        task = pdfjs.getDocument({
          cMapPacked: true,
          cMapUrl: `${assetUrl}cmaps/`,
          data: new Uint8Array(bytes),
          iccUrl: `${assetUrl}iccs/`,
          standardFontDataUrl: `${assetUrl}standard_fonts/`,
          wasmUrl: `${assetUrl}wasm/`,
        });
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
  // instead of cropping it. The pane only exists once the document has loaded,
  // so the padded box the pages sit in is held as state rather than a ref: an
  // effect on mount would run against the loading screen and never measure
  // anything. Its content box is the room a page may take, not the pane's own
  // width: the padding is not somewhere a page may go, and counting it was
  // what pushed the document sideways in a narrow window.
  // ResizeObserver reports the content box, so the padding is already out of
  // the number it gives, and it fires on observe so nothing has to be measured
  // by hand first.
  useEffect(() => {
    if (stage === undefined) {
      return undefined;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry !== undefined) {
        setWidth(entry.contentRect.width);
      }
    });
    observer.observe(stage);
    return (): void => {
      observer.disconnect();
    };
  }, [stage]);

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
  const pageWidth = Math.max(160, Math.min(width, 900)) * zoom;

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
            <Minus className="h-3.5 w-3.5" />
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
            <Plus className="h-3.5 w-3.5" />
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

      <div
        ref={(element) => {
          setPane(element ?? undefined);
        }}
        className="min-h-0 flex-1 overflow-auto"
        aria-label="Pages"
        role="region"
      >
        <div
          ref={(element) => {
            setStage(element ?? undefined);
          }}
          className="flex flex-col gap-6 p-8"
        >
          {Array.from({ length: loaded.pageCount }, (_, index) => (
            <PdfPage
              key={String(index + 1)}
              doc={loaded.doc}
              pageNumber={index + 1}
              width={pageWidth}
              root={pane}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
