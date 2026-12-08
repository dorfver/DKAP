// Signed e-invoice QR (R5, D14): find QR codes on the first pages, decode the IRP's signed JWT and keep the
// one whose buyer GSTIN is a Dorf Ketal GSTIN (O28 rule: bundles carry QRs of other parties' invoices).
// The signature check needs the IRP public keys (waits, gap list s.4); until then the QR fields are marked
// "signature not yet checked" but still win over the text layer and the AI.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { readBarcodes, prepareZXingModule } from 'zxing-wasm/reader';
import { pagePng } from './pdf.js';

let ready: Promise<unknown> | null = null;
function prepare() {
  if (!ready) {
    const req = createRequire(import.meta.url);
    const wasm = fs.readFileSync(req.resolve('zxing-wasm/reader/zxing_reader.wasm'));
    ready = prepareZXingModule({ overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer }, fireImmediately: true });
  }
  return ready;
}

export type EInvoiceQr = { sellerGstin: string; buyerGstin: string; docNo: string; docType: string; docDate: string;
  totalValue: number; itemCount: number | null; mainHsn: string | null; irn: string; irnDate: string | null; page: number };

const b64url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4), 'base64');
const iso = (d: string) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(d ?? ''); return m ? `${m[3]}-${m[2]}-${m[1]}` : d; };

/** Decodes the payload of a signed e-invoice QR (no signature check). */
export function decodeEInvoice(text: string): Omit<EInvoiceQr, 'page'> | null {
  const parts = String(text).trim().split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(b64url(parts[1]).toString('utf8'));
    let data = payload.data ?? payload;
    if (typeof data === 'string') data = JSON.parse(data);
    if (!data?.SellerGstin) return null;
    return { sellerGstin: String(data.SellerGstin).toUpperCase(), buyerGstin: String(data.BuyerGstin ?? '').toUpperCase(), docNo: String(data.DocNo ?? ''),
      docType: String(data.DocTyp ?? ''), docDate: iso(String(data.DocDt ?? '')), totalValue: Number(data.TotInvVal ?? 0),
      itemCount: data.ItemCnt != null ? Number(data.ItemCnt) : null, mainHsn: data.MainHsnCode ? String(data.MainHsnCode) : null,
      irn: String(data.Irn ?? ''), irnDate: data.IrnDt ? String(data.IrnDt) : null };
  } catch { return null; }
}

/** QR codes on the first pages; returns the DK one (or null) and the others found (bundles). */
export async function findEInvoiceQr(buf: Buffer, mime: string, pages: number, dkGstins: Set<string>, maxPages = 3) {
  await prepare();
  let dk: EInvoiceQr | null = null; const others: string[] = []; let codes = 0;
  for (let i = 0; i < Math.min(pages, maxPages); i++) {
    const png = pagePng(buf, mime, i);
    const found = await readBarcodes(new Blob([new Uint8Array(png)]), { formats: ['QRCode'], tryHarder: true, maxNumberOfSymbols: 6 });
    for (const f of found) {
      codes++;
      const q = decodeEInvoice(f.text);
      if (!q) continue;
      if (!dk && dkGstins.has(q.buyerGstin)) dk = { ...q, page: i + 1 };
      else others.push(`${q.docNo} / ${q.buyerGstin}`);
    }
    if (dk) break;
  }
  return { qr: dk, others, codes };
}
