// PDF and image pages for the reader: text layer per page, page images as JPEG (about 4x smaller than PNG,
// UAT round 1) and high-resolution grey images for the QR finder. MuPDF runs as WebAssembly, so the
// server image needs no system packages (proven 24-Nov on the DK samples).
import * as mupdf from 'mupdf';

export type Page = { no: number; text: string; jpeg?: Buffer };

export function openDoc(buf: Buffer, mime: string) {
  return mupdf.Document.openDocument(buf, mime === 'application/pdf' ? 'application/pdf' : mime);
}

export function pageCount(buf: Buffer, mime: string): number {
  const d = openDoc(buf, mime);
  try { return d.countPages(); } finally { d.destroy?.(); }
}

/** Text layer of every page (empty for scans). */
export function pageTexts(buf: Buffer, mime: string): string[] {
  const d = openDoc(buf, mime);
  const out: string[] = [];
  try {
    for (let i = 0; i < d.countPages(); i++) {
      const p = d.loadPage(i);
      out.push(mime === 'application/pdf' ? p.toStructuredText('preserve-whitespace').asText().trim() : '');
    }
  } finally { d.destroy?.(); }
  return out;
}

/** One page as JPEG at the given resolution. */
export function pageJpeg(buf: Buffer, mime: string, index: number, dpi = 150, quality = 80): Buffer {
  const d = openDoc(buf, mime);
  try {
    const p = d.loadPage(index);
    const pix = p.toPixmap(mupdf.Matrix.scale(dpi / 72, dpi / 72), mupdf.ColorSpace.DeviceRGB, false, true);
    return Buffer.from(pix.asJPEG(quality));
  } finally { d.destroy?.(); }
}

/** One page as PNG at 300 dpi for the QR finder. */
export function pagePng(buf: Buffer, mime: string, index: number, dpi = 300): Buffer {
  const d = openDoc(buf, mime);
  try {
    const p = d.loadPage(index);
    const pix = p.toPixmap(mupdf.Matrix.scale(dpi / 72, dpi / 72), mupdf.ColorSpace.DeviceGray, false, true);
    return Buffer.from(pix.asPNG());
  } finally { d.destroy?.(); }
}
