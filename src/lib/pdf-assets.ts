/**
 * pdf.js loads parts of itself at runtime instead of through the bundle: the
 * parser worker, the Adobe CMaps, the standard font data, the JPX/JBIG2/ICC
 * decoders. scripts/build.ts copies them out of node_modules into a directory
 * named after the pdf.js version, and the viewer points the document at the
 * same place.
 *
 * The version in the path is what keeps the public directory's immutable cache
 * honest: a newer pdf.js cannot be served older parts, and the old directory
 * is dropped by the next build.
 */
const pdfAssetDir = (version: string): string => `pdf.${version}`;

/** The asset directory as an absolute URL, so the worker resolves it the same
 *  way the page does. */
const pdfAssetUrl = (version: string): string =>
  new URL(`${pdfAssetDir(version)}/`, document.baseURI).href;

export { pdfAssetDir, pdfAssetUrl };
