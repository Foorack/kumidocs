// Import khroma before mermaid so the HMR bundler doesn't give it an empty module.
// oxlint-disable-next-line import/no-duplicates, import/no-unassigned-import
import "khroma";
// Named import to force Bun to trace khroma's re-export chain.
// oxlint-disable-next-line @typescript-eslint/no-unused-vars, import/no-duplicates
import "./index.css";
// KaTeX prints every formula twice, as MathML for screen readers and as HTML for
// the eye. Its stylesheet hides the first and lays out the second.
// oxlint-disable-next-line import/no-unassigned-import
import "katex/dist/katex.min.css";
import App from "./app";
import { StrictMode } from "react";
import { adjust as _khromaAdjust } from "khroma";
import { createRoot } from "react-dom/client";
import { registerMermaidIcons } from "@/client/register-mermaid-icons";

const elemOrNull = document.querySelector("#root");
if (!elemOrNull) {
  throw new Error("Root element #root not found in document");
}
const elem = elemOrNull;

// The favicon link lives here rather than in index.html so the page needs no
// inline script, which lets the CSP drop 'unsafe-inline' from script-src.
document.head.append(
  Object.assign(document.createElement("link"), {
    href: "/favicon.ico",
    rel: "icon",
    type: "image/png",
  }),
);

const app = (
  <StrictMode>
    <App />
  </StrictMode>
);

// Register Mermaid icon pack loaders. Nothing downloads until a diagram uses an icon.
void registerMermaidIcons();

// Import.meta.hot is available in Bun dev (HMR) mode; undefined after production bundling
// Bun requires direct access to import.meta.hot.data: no aliasing
interface HotData {
  root?: ReturnType<typeof createRoot>;
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Bun types import.meta.hot as always-truthy but it is undefined after production bundling
// oxlint-disable-next-line typescript/no-unnecessary-condition
if (import.meta.hot === undefined) {
  createRoot(elem).render(app);
} else {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const data = import.meta.hot.data as HotData;
  data.root ??= createRoot(elem);
  data.root.render(app);
}
