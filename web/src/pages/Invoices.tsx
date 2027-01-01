import { DraftList, useDrafts, type Draft } from '../components/Drafts';
import { PagedRows } from '../components/Paged';
import { DataTable, type Col } from '../components/DataTable';
// Release 3, option A: non-PO invoices, built to the prototype (vupload, vinv, inbox / done, apq / allinv, reviewPage):
//   Supplier:  Submit invoice (file left, header / lines / checks right) · My invoices (status, queries, resubmit)
//   Approver:  My approvals · Approved by me (review page with Approve / Query / Reject)
//   AP Finance: AP review queue · Bills (review page: Details, Invoice PDF, Checks, Accounting & tax, History; Send to Oracle)
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, has, type Me, ouName, showIds, todayIst, daysFromToday } from '../api';
import { V47BillCards } from './V47';
import { CustomsCard } from './Customs';
import { type Check, CheckTable, ConfirmAction, Field, HistoryCard, Pill, RefreshButton, SearchPanel, Select, fileToUpload, fmtD, pillKind, worst } from '../components/Ui';
import { Combo, Lov, loadLov } from '../components/Lov';
import { BillFacts, DocsCard, LateGstCard, LdOnBill, PaymentsCard, QueriesCard, TdsCard } from './NonPO';
import { PoAccounting, PoMatchTab, PoOracleCard } from './Po';

const inr = (n: number) => '₹' + (Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const KIND: Record<string, string> = { DRAFT: '', RELEASED: 'info', PENDING_APPROVAL: 'info', QUERY: 'warn', SUPPLIER_CONFIRM: 'warn', AP_REVIEW: 'info', POSTING: 'info', ORACLE_ERROR: 'bad', IN_ORACLE: 'ok', REJECTED: 'bad', CANCELLED: '' };
const St = ({ s, label }: { s: string; label: string }) => <Pill k={KIND[s] ?? ''}>{label}</Pill>;
const FLOW = ['Submitted', 'Approved', 'AP review', 'In Oracle'];
const flowAt = (s: string) => ({ PENDING_APPROVAL: 0, QUERY: 0, AP_REVIEW: 2, POSTING: 2, ORACLE_ERROR: 2, IN_ORACLE: 3 } as Record<string, number>)[s] ?? -1;
// v46a PO invoice (prototype): Submitted › AP review › Released › Validated › Paid
const FLOW_PO = ['Submitted', 'AP review', 'Released', 'Validated', 'Paid'];
const flowAtPo = (s: string, paid?: boolean) => paid ? 4 : ({ DRAFT: -1, QUERY: 0, AP_REVIEW: 1, RELEASED: 2, IN_ORACLE: 3 } as Record<string, number>)[s] ?? -1;
function Flow({ s, po, paid }: { s: string; po?: boolean; paid?: boolean }) {
  const at = po ? flowAtPo(s, paid) : flowAt(s);
  return <div className="steps">{(po ? FLOW_PO : FLOW).map((f, n) => <button key={f} disabled className={n < at || (n === at && (s === 'IN_ORACLE' || paid)) ? 'done' : ''} aria-current={n === at ? 'step' : undefined}>{f}</button>)}</div>;
}
const HIST: Record<string, string> = { INVOICE_SUBMITTED: 'Submitted', INVOICE_RESUBMITTED: 'Corrected and submitted again', INVOICE_APPROVE: 'Approved', INVOICE_QUERY: 'Query to supplier',
  INVOICE_REJECT: 'Rejected', INVOICE_WITHDRAWN: 'Withdrawn by supplier', INVOICE_CODED: 'Accounting saved', INVOICE_SENT_TO_ORACLE: 'Sent to Oracle',
  INVOICE_ORACLE_RETRY: 'Oracle retry', INVOICE_IN_ORACLE: 'In Oracle', INVOICE_ORACLE_ERROR: 'Oracle error', INVOICE_REASSIGNED: 'Approver reassigned',
  INVOICE_LATE_GST_ACCEPTED: 'Supplier accepted without GST', INVOICE_LATE_GST_DECLINED: 'Supplier declined (late GST)', INVOICE_DOC_ADDED: 'Document added',
  INVOICE_INTERNAL_QUERY: 'Internal question', INVOICE_QUERY_ANSWERED: 'Internal question answered', LD_MEMO_RAISED: 'LD debit memo raised', ADVANCE_REQUESTED: 'Advance requested',
  RECURRING_BILL_MADE: 'Prepared from the recurring schedule' };

// v47 (Decision Log 3.46): Wide view - the invoice gets about two thirds of the screen beside the form (the browser's PDF viewer then
// shows its tools as icons); remembered in this browser and the same on every page that shows an invoice copy.
const WIDE_KEY = 'dkap.viewer.wide';
const wideNow = () => { try { return localStorage.getItem(WIDE_KEY) === '1'; } catch { return false; } };
const applyWide = (on: boolean) => { document.body.classList.toggle('wideview', on); };
applyWide(wideNow());
function useWide(): [boolean, (v: boolean) => void] {
  const [w, setW] = useState(wideNow);
  useEffect(() => { const h = () => setW(wideNow()); addEventListener('dkap:wide', h); return () => removeEventListener('dkap:wide', h); }, []);
  return [w, (v: boolean) => { try { localStorage.setItem(WIDE_KEY, v ? '1' : '0'); } catch { /* private window */ } applyWide(v); dispatchEvent(new Event('dkap:wide')); }];
}
/** PDFs open fitted to the width of the frame (3.46). */
export const fitWidth = (src: string) => src.includes('#') ? src : `${src}#view=FitH`;

/** The invoice copy: PDF in a frame, an image as an image (prototype viewer()). */
export function Viewer({ src, mime, name }: { src: string | null; mime?: string; name?: string }) {
  const [wide, setWide] = useWide();
  if (!src) return <div className="card viewer empty"><p className="hint">The invoice copy appears here once you attach it.</p></div>;
  const img = mime?.startsWith('image/');
  return <div className="card viewer"><div className="prow between"><b className="small">{name ?? 'Invoice copy'}</b>
      <span className="prow" style={{ gap: 10 }}>
        <button type="button" className={`btn sm ${wide ? '' : 'ghost'} widebtn`} aria-pressed={wide} title={wide ? 'Back to the normal split' : 'Give the invoice about two thirds of the screen'}
          onClick={() => setWide(!wide)}>{wide ? '⇤ Normal view' : '⇔ Wide view'}</button>
        <a className="small" href={src} target="_blank" rel="noreferrer">Open in a new tab</a></span></div>
    {img ? <img src={src} alt="Invoice copy" style={{ maxWidth: '100%' }} /> : <iframe title="Invoice copy" src={fitWidth(src)} style={{ width: '100%', height: '70vh', border: 0 }} />}</div>;
}

// ------------------------------------------------------------------ Supplier: Submit invoice
type Line = { description: string; hsnSac: string; qty: string; uom: string; rate: string; gstType: string; gstRate: string;
  salesDocNo?: string; salesDocType?: string; importRef?: string; importRefType?: string; containerNo?: string; consignmentNo?: string; lrNo?: string; vehicleNo?: string; ewayBill?: string;
  employeeCode?: string; travellerName?: string; period?: string; reimbursement?: boolean; showRefs?: boolean;
  // v46i (3.42 pt 8): lane of a transport line - Dorf Ketal only (Indexer / AP); kept from the reading, never shown to the supplier
  laneFrom?: string; laneTo?: string; vehicleType?: string; carrier?: string; hazardous?: boolean | null; trips?: string };
const newLine = (): Line => ({ description: '', hsnSac: '', qty: '1', uom: 'Nos', rate: '', gstType: 'CGST+SGST', gstRate: '18' });
const REF_KEYS = ['salesDocNo', 'importRef', 'containerNo', 'consignmentNo', 'lrNo', 'vehicleNo', 'ewayBill', 'employeeCode', 'travellerName', 'period'];

type Up = { fileName: string; mime: string; base64: string; url: string; readingId?: number };

// v42: R4 fields (confirm against the image unless the signed e-invoice QR gave them, R5) and where each came from
const R4: [string, string][] = [['invoiceNum', 'Invoice number'], ['invoiceDate', 'Invoice date'], ['supplierGstin', 'Your GSTIN'], ['dkGstin', 'Dorf Ketal GSTIN'],
  ['taxable', 'Taxable value'], ['gst', 'GST amount'], ['total', 'Invoice total']];
const SRC_KEY: Record<string, string> = { invoice_number: 'invoiceNum', invoice_date: 'invoiceDate', seller_gstin: 'supplierGstin', buyer_gstin: 'dkGstin',
  total_amount: 'total', taxable_amount: 'taxable', cgst: 'gst', igst: 'gst' };
const SRC_LABEL: Record<string, string> = { QR: 'Signed e-invoice QR', TEXT: 'PDF text layer', 'TEXT+AI': 'PDF text and AI agree', AI: 'AI reading', TYPED: 'Typed' };
const DOCMAP: Record<string, string> = { 'credit note': 'Credit Note', 'debit note': 'Debit Note', 'bill of supply': 'Bill of Supply' };

/** Turns a reading into the form (v42 AI2). Values stay editable; R4 fields wait for the supplier's tick unless from the QR. */
function prefillFrom(res: any, setup: any, base: any) {
  const n = (x: any) => (x === null || x === undefined || x === '' ? '' : String(x));
  const gst = (Number(res.cgst) || 0) + (Number(res.sgst) || 0) + (Number(res.igst) || 0);
  const gstType = Number(res.igst) ? 'IGST' : (Number(res.cgst) || Number(res.sgst)) ? 'CGST+SGST' : 'NONE';
  const hdrPct = Number(res.taxable_amount) && gst ? Math.round(gst / Number(res.taxable_amount) * 1000) / 10 : 0;
  const site = setup.gstSites.find((g: any) => res.seller_gstin && String(g.label).startsWith(res.seller_gstin));
  const locs = setup.locations.filter((l: any) => res.buyer_gstin && String(l.label).startsWith(res.buyer_gstin));
  const lines: Line[] = (res.lines ?? []).map((l: any) => {
    // a single line without its amount takes the bill's taxable value (Mitesh 25-Nov: taxable showed 0)
    const qty = Number(l.quantity) || 1; const amt = Number(l.amount) || ((res.lines ?? []).length === 1 && !Number(l.rate) ? Number(res.taxable_amount) || 0 : 0);
    const rate = l.rate != null && Math.abs(Number(l.rate) * qty - amt) < 1 ? Number(l.rate) : (qty ? amt / qty : amt);
    const pass = !!l.reimbursement;
    const ln: Line = { description: n(l.description).slice(0, 240), hsnSac: n(l.hsn_sac).replace(/\D/g, ''), qty: String(qty), uom: n(l.uom) || 'Nos', rate: String(Math.round(rate * 10000) / 10000),
      gstType: pass ? 'NONE' : gstType, gstRate: String(pass ? 0 : (l.gst_rate_percent ?? hdrPct)),
      salesDocNo: n(l.sales_doc_no), importRef: n(l.import_ref), importRefType: ['BL', 'AWB', 'BOE', 'SB', 'CONSIGNMENT', 'SHIPMENT'].includes(String(l.import_ref_type)) ? l.import_ref_type : '', containerNo: n(l.container_no), consignmentNo: n(l.consignment_no), lrNo: n(l.lr_no), vehicleNo: n(l.vehicle_no), ewayBill: n(l.eway_bill),
      employeeCode: n(l.employee_code), travellerName: n(l.traveller_name), period: n(l.period), reimbursement: pass,
      laneFrom: n(l.lane_from), laneTo: n(l.lane_to), vehicleType: n(l.vehicle_type), carrier: n(l.carrier), hazardous: typeof l.hazardous === 'boolean' ? l.hazardous : null, trips: l.trips != null ? String(l.trips) : '' };
    ln.showRefs = REF_KEYS.some(k => (ln as any)[k]);
    return ln;
  });
  return { ...base, docType: DOCMAP[String(res.document_type ?? '').toLowerCase()] ?? 'Tax Invoice', invoiceNum: n(res.invoice_number).slice(0, 30),
    invoiceDate: /^\d{4}-\d{2}-\d{2}$/.test(n(res.invoice_date)) ? res.invoice_date : '', reverseCharge: !!res.reverse_charge, irn: n(res.irn),
    requesterId: personFrom(res.dk_people, setup.people) ?? base.requesterId,
    supGstSiteId: site ? site.id : base.supGstSiteId, ouLocationId: locs.length === 1 ? locs[0].id : res.dk_location_id && setup.locations.some((l: any) => l.id === res.dk_location_id) ? res.dk_location_id : base.ouLocationId,
    poNumber: n(res.po_number), dkInternalRef: n(res.dk_internal_ref), ackNo: n(res.ack_no), ackDate: /^\d{4}-\d{2}-\d{2}$/.test(n(res.ack_date)) ? res.ack_date : '',
    ewayBill: n(res.eway_bill), currency: n(res.currency).toUpperCase() || 'INR', supplierCountry: n(res.supplier_country), roundOff: String(Number(res.round_off) || 0), readTotal: Number(res.total_amount) || null,
    lines: lines.length ? lines : base.lines };
}

/** L1 (v43n, AP only): expected logistics cost in Oracle LCM for the line's Dorf Ketal documents and this supplier vs the billed taxable value. */
function LcmCard({ rows }: { rows: any[] }) {
  const err = rows.find(r => r.error);
  return <div className="card"><h3>Expected cost in Oracle LCM</h3>
    <p className="hint">From the logistics cost tracking (DK_LCM) of the Dorf Ketal documents on each line, for this supplier only. For AP: the supplier does not see this.</p>
    {err ? <div className="msg warn">LCM could not be read now: {err.error}</div> :
    <div className="wrap"><table className="tbl"><thead><tr><th>Line</th><th>DK document(s)</th><th>Expected (LCM)</th><th className="num">Expected</th><th className="num">Billed (taxable)</th><th className="num">Difference</th></tr></thead>
      <tbody>{rows.map(r => {
        const off = Math.abs(r.diff) > 1;
        return <tr key={r.lineNo}><td>{r.lineNo}</td><td>{r.docs.join(', ')}</td>
          <td>{r.expected.length ? r.expected.map((e: any) => <div key={e.type} className="small">{e.type}: {inr(e.amount)}</div>) : <span className="small">Nothing for this supplier{r.otherVendors ? ` (${r.otherVendors} line(s) for other vendors)` : ''}</span>}</td>
          <td className="num">{r.expected.length ? inr(r.expectedTotal) : '–'}</td><td className="num">{inr(r.billed)}</td>
          <td className="num">{r.expected.length ? <span className={off ? 'pill warn' : 'pill ok'}>{off ? inr(r.diff) : 'Matches'}</span> : '–'}</td></tr>;
      })}</tbody></table></div>}
  </div>;
}

/** The Dorf Ketal person named on the bill ("1st Approver-Paris Sir"): every word of the name in exactly one person's name. */
/** S5: a read value the supplier changed by hand is marked TYPED (Dorf Ketal users see where each value came from). */
function typedOver(src: Record<string, string>, d: any, init: any): Record<string, string> {
  if (!init) return src;
  const out = { ...src };
  for (const [k, f] of [['invoiceNum', 'invoiceNum'], ['invoiceDate', 'invoiceDate'], ['supplierGstin', 'supGstSiteId'], ['dkGstin', 'ouLocationId']] as const)
    if (out[k] && out[k] !== 'TYPED' && String(d[f] ?? '') !== String(init[f] ?? '')) out[k] = 'TYPED';
  return out;
}
function personFrom(named: string[] | undefined, people: any[]): number | null {
  for (const nm of named ?? []) {
    const w = nm.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = people.filter((p: any) => { const pw = String(p.name).toLowerCase().split(/\s+/); return w.every(x => pw.includes(x)); });
    if (hit.length === 1) return hit[0].id;
  }
  return null;
}

/** In-page panel "AI reading" (prototype MODALS.ai, shown in the page: no pop-ups). */
export function ReadingPanel({ r, onClose }: { r: any; onClose: () => void }) {
  const [t, setT] = useState('read');
  const res = r.result ?? {};
  const rows: [string, any][] = [['Supplier', res.seller_name], ['Supplier GSTIN', res.seller_gstin], ['Dorf Ketal GSTIN (bill-to)', res.buyer_gstin], ['Invoice number', res.invoice_number],
    ['Invoice date', res.invoice_date], ['PO number', res.po_number], ['Dorf Ketal reference (stamp)', res.dk_internal_ref], ['IRN', res.irn], ['Taxable value', res.taxable_amount],
    ['CGST / SGST / IGST', [res.cgst, res.sgst, res.igst].map(x => x ?? 0).join(' / ')], ['Pass-through', res.reimbursement_amount], ['Total', res.total_amount], ['Currency', res.currency]];
  return <div className="card"><div className="sec-title"><h3>Reading of the file</h3><button className="btn sm ghost" onClick={onClose}>Hide</button></div>
    <div className="steps" role="tablist" style={{ marginTop: 8 }}>{[['read', 'Read from the file'], ['src', 'Where each value came from'], ['chk', 'Checks']].map(([k, l]) =>
      <button key={k} aria-current={t === k ? 'step' : undefined} onClick={() => setT(k)}>{l}</button>)}</div>
    {t === 'read' && <><dl className="kv kv2" style={{ marginTop: 10 }}>{rows.filter(([, x]) => x !== undefined && x !== null && x !== '').map(([k, x]) => <div key={k}><dt>{k}</dt><dd className="mono small">{String(x)}</dd></div>)}</dl>
      <p className="hint small">{(res.lines ?? []).length} line(s) read. {res.notes ? `Note: ${res.notes}` : ''}</p>
      {res.dk_location_note && <div className="msg warn small">Dorf Ketal location: {res.dk_location_note} – pick the unit.</div>}</>}
    {t === 'src' && <div className="wrap" style={{ marginTop: 10 }}><table className="tbl compact"><thead><tr><th>Field</th><th>Source</th></tr></thead>
      <tbody>{Object.entries(r.sources ?? {}).filter(([k]) => k !== 'lines').map(([k, x]) => <tr key={k}><td>{r.fieldLabels?.[k] ?? k.replace(/_/g, ' ')}</td>
        <td>{x === 'QR' ? <span className="verified">VERIFIED · QR</span> : SRC_LABEL[String(x)] ?? String(x)}</td></tr>)}</tbody></table>
      <p className="hint small" style={{ marginTop: 6 }}>Pages: {r.pages ?? '—'}{r.pagesSent ? ` (sent to AI: ${r.pagesSent}; T = text, I = image)` : ''} · {r.model ? `AI model ${r.model}${r.fallback ? ' (second reading)' : ''}` : 'AI not used'} · {r.wallSeconds ?? '—'} s.
        {r.qr ? ' The e-invoice QR signature is checked once the IRP public keys are set up.' : ''}</p></div>}
    {t === 'chk' && <div style={{ marginTop: 10 }}><CheckTable checks={r.checks ?? []} empty="Nothing to flag in the reading." /></div>}
  </div>;
}
/** via (v42 Indexer): the same page, filled for the supplier the indexer linked; endpoints under /api/indexer/items/:id. */
export function SubmitInvoice({ edit, done, preset, onDiscard, onBack, onCancel, via, saved, itemSaved, initVerified }: { edit?: any; done?: (id: number, ref?: string) => void; preset?: Up; onDiscard?: () => void; onBack?: () => void; onCancel?: () => void; via?: string;
  saved?: { id: number; d: any }; itemSaved?: { data: any; by: string | null; at: string } | null; initVerified?: Record<string, string> }) {
  const [setup, setSetup] = useState<any>(null);
  const [d, setD] = useState<any>(() => edit ? { ...edit, invoiceDate: edit.invoiceDate?.slice(0, 10), origInvoiceDate: edit.origInvoiceDate?.slice(0, 10) ?? '',
      lines: edit.lines.map((l: any) => ({ ...l, qty: String(l.qty), rate: String(l.rate), gstRate: String(l.gstRate), hsnSac: l.hsnSac ?? '', uom: l.uom ?? '' })) }
    : { docType: 'Tax Invoice', invoiceNum: '', invoiceDate: '', supGstSiteId: null, ouLocationId: null, reverseCharge: false, irn: '', origInvoiceNum: '', origInvoiceDate: '',
        description: '', roundOff: '0', requesterId: null, lines: [newLine()] });
  const init0 = useRef(d);                       // Cancel puts the form back to how it opened
  const [file, setFile] = useState<Up | null>(preset ?? null);
  // v42 reading of the uploaded file (background): prefill once, then the supplier confirms the R4 fields
  const [reading, setReading] = useState<any>(null); const [showRead, setShowRead] = useState(false);
  const [confirmed, setConfirmed] = useState<string[]>([]); const prefilled = useRef(false);
  const [readingId, setReadingId] = useState<number | null>(edit ? edit.readingId ?? null : preset?.readingId ?? null);
  // v46i (3.42 pt 3): the supplier sees no reading details, sources or VERIFIED tags; Dorf Ketal (Indexer, via) keeps them
  const supplierView = !via;
  const noFile = !!saved && !edit && !(file?.base64);
  const [rereadBusy, setRereadBusy] = useState(false);
  const sources: Record<string, string> = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(reading?.sources ?? {})) { const m = SRC_KEY[k]; if (m && (out[m] !== 'AI' || v === 'QR')) out[m] = String(v); }
    if (out.gst !== 'QR') out.gst = reading ? 'AI' : 'TYPED';
    return out;
  }, [reading]);
  const [supp, setSupp] = useState<{ fileName: string; mime: string; base64: string; docName: string }[]>([]);
  const [suppName, setSuppName] = useState('');
  const [pv, setPv] = useState<{ checks: Check[]; totals: { taxable: number; gst: number; total: number }; lines: any[]; po?: any; candidates?: Record<number, any[]>; links?: any[] } | null>(null);
  const [pvErr, setPvErr] = useState('');   // the preview's own error (a value too long, …) is shown, not swallowed (Mitesh 25-Nov: taxable 0)
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  // Save (Mitesh 24-Nov): the typed header and lines are kept for this file; opening the same file again offers them back
  const dr = useDrafts<{ d: any; file: string | null }>(via ? 'bill_entry' : 'invoice');
  // v46g point 8: opened from "Saved, not sent": the saved values win over a new reading of the file
  useEffect(() => { if (saved) { dr.setId(saved.id); setD(saved.d); init0.current = saved.d; prefilled.current = true; } }, [saved?.id]);
  // v47e (3.68 point 5): an Indexer queue item saved earlier opens with its saved values and ticks (not the reading again)
  useEffect(() => { const x = itemSaved?.data; if (via && x?.d) { setD(x.d); setConfirmed(Array.isArray(x.confirmed) ? x.confirmed : []); init0.current = x.init ?? x.d; prefilled.current = true; } }, [via, itemSaved?.at]);
  const [itemNote, setItemNote] = useState(itemSaved ? `Saved by ${itemSaved.by ?? 'someone'} on ${new Date(itemSaved.at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}: the saved values and ticks are back.` : '');
  const saveItem = async () => {
    try { await api(`${via}/saved`, { data: { d, confirmed, init: init0.current } }, 'PUT');
      setItemNote(`Saved on this queue item at ${new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}. It shows in the queue as "Saved – in progress"; opening it again brings back these values and ticks.`); }
    catch (e) { setItemNote((e as Error).message); }
  };
  useEffect(() => { api(via ? `${via}/setup` : '/api/supplier/invoice-setup').then(setSetup).catch(e => setMsg({ t: 'err', s: e.message })); }, []);
  useEffect(() => {                                    // poll the reading until it is done (1.5 s)
    if (!readingId) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await api(`/api/reading/${readingId}`);
        if (stop) return;
        setReading(r);
        if (r.status === 'DONE' || r.status === 'FAILED') return;
      } catch { /* try again */ }
      if (!stop) setTimeout(tick, 1500);
    };
    tick(); return () => { stop = true; };
  }, [readingId]);
  useEffect(() => {
    if (edit || prefilled.current || !setup || reading?.status !== 'DONE') return;
    prefilled.current = true;
    setD((x: any) => { const nx = prefillFrom(reading.result ?? {}, setup, x);
      // v46g point 4: billing an ERS GRN from the PO page - the PO number is known when the reading did not find one
      try { const g = JSON.parse(sessionStorage.getItem('dkap:billGrn') ?? 'null'); if (g?.po && !String(nx.poNumber ?? '').trim()) { nx.poNumber = g.po; nx.kind = 'PO'; } } catch { /* ignore */ }
      init0.current = nx; return nx; });
  }, [reading, setup, edit]);
  // v46a: a PO invoice goes through this same page (prototype vupload): the PO number of an open PO, then the PO line and GRN on each line
  const poMode = !via && (d.kind ? d.kind === 'PO' : !!String(d.poNumber ?? '').trim());
  const body = useMemo(() => ({ ...d, kind: poMode ? 'PO' : 'NONPO', requesterId: poMode ? null : d.requesterId || null, roundOff: Number(d.roundOff) || 0, supGstSiteId: d.supGstSiteId || null, ouLocationId: d.ouLocationId || null, 
    docNames: supp.map(x => x.docName), readingId, fieldSources: readingId ? typedOver(sources, d, init0.current) : undefined, confirmedFields: confirmed,
    readTotal: reading?.result?.total_amount ?? null, ackDate: d.ackDate || '',
    lines: d.lines.map(({ showRefs, ...l }: Line) => ({ ...l, qty: Number(l.qty) || 0, rate: Number(l.rate) || 0, gstRate: l.gstType === 'NONE' ? 0 : Number(l.gstRate) || 0,
      salesDocType: l.salesDocType || null, importRefType: l.importRefType || null, trips: l.trips ? Number(l.trips) || null : null,
      poLineLocationId: poMode ? (l as any).poLineLocationId || null : null, grn: poMode && (l as any).grnPick ? [{ shipmentLineId: Number((l as any).grnPick) }] : undefined })) }), [d, supp, readingId, sources, confirmed, reading, poMode]);
  // v47e (3.68 point 2): line taxable, GST and the totals are worked out here at once (as the server: qty x rate, CGST / SGST each
  // rounded) - they no longer wait for the checks, whose Oracle look-up of the Dorf Ketal references can be slow
  const lc = useMemo(() => localLines(body.lines), [body.lines]);
  const lt = useMemo(() => ({ taxable: r2(lc.reduce((a, l) => a + l.taxable, 0)), gst: r2(lc.reduce((a, l) => a + l.gstAmount, 0)),
    total: r2(lc.reduce((a, l) => a + l.taxable + l.gstAmount, 0) + (Number(body.roundOff) || 0)) }), [lc, body.roundOff]);
  const pvSeq = useRef(0);
  useEffect(() => {                                    // live checks while typing (as registration, 400 ms)
    if (!setup) return;
    // v47e (3.68 point 3a): only the newest answer is shown - an older, slower one can no longer bring back a FAIL already fixed
    const t = setTimeout(() => { const n = ++pvSeq.current;
      api(via ? `${via}/preview` : '/api/supplier/invoices/preview', { draft: body, hasDoc: !!file || !!edit?.docs?.length || !!readingId, id: edit?.id })
        .then(x => { if (n === pvSeq.current) { setPv(x); setPvErr(''); } }).catch(e => { if (n === pvSeq.current) setPvErr(e.message); }); }, 400);
    return () => clearTimeout(t);
  }, [body, file, setup, edit]);
  // v47h (3.75 point 3): every hook sits above the first early return - a hook after it blanked the screen in v47g
  const [srvChecks, setSrvChecks] = useState<Check[] | null>(null);   // the checks the server gave when Submit was refused
  const [showAll, setShowAll] = useState(false);
  useEffect(() => { setSrvChecks(null); }, [pv]);   // a new check result replaces what the server gave at Submit
  // v47i (3.78 point 3): seconds since Submit was pressed, shown on the button
  const [busySec, setBusySec] = useState(0);
  useEffect(() => { if (!busy) { setBusySec(0); return; } const t = setInterval(() => setBusySec(x => x + 1), 1000); return () => clearInterval(t); }, [busy]);
  if (!setup) return msg ? <div className="msg err">{msg.s}</div> : null;
  const set = (k: string, v: any) => setD((x: any) => ({ ...x, [k]: v }));
  const setL = (n: number, k: keyof Line, v: string) => setD((x: any) => ({ ...x, lines: x.lines.map((l: Line, i: number) => i === n ? { ...l, [k]: v } : l) }));
  // v46j (3.44 point 4): Dorf Ketal sees where each value came from as a bold label - AI – Check (amber), From E-Invoice QR (green),
  // Typed (grey), ✓ Checked (green, once ticked); the supplier keeps only the CONFIRM tick (v46i 3.42 pt 3)
  const tick = (k: string) => <label className="mustc"><input type="checkbox" checked={confirmed.includes(k)} onChange={e => setConfirmed(c => e.target.checked ? [...c, k] : c.filter(x => x !== k))} /> CONFIRM</label>;
  // v47e (3.68 point 3b): a field two sources agree on is verified - no tick
  const ver: Record<string, string> = (pv as any)?.verified ?? initVerified ?? {};   // v47g (3.70 point 1): the server's marks from the queue until the first check returns
  const tag = (k: string) => !readingId ? null : ver[k] ? <span className="srcl ok" title={ver[k]}>✓ Verified</span>
    : supplierView ? (sources[k] === 'QR' ? null : tick(k))
    : sources[k] === 'QR' ? <span className="srcl qr">From E-Invoice QR</span>
    : <>{confirmed.includes(k) ? <span className="srcl ok">✓ Checked</span> : sources[k] && sources[k] !== 'TYPED' ? <span className="srcl ai">AI – Check</span> : <span className="srcl typed">Typed</span>}{tick(k)}</>;
  const lbl = (text: string, k: string) => <>{text} {tag(k)}</>;
  const setR = (n: number, k: keyof Line, v: any) => setD((x: any) => ({ ...x, lines: x.lines.map((l: Line, i: number) => i === n ? { ...l, [k]: v } : l) }));
  const loc = setup.locations.find((l: any) => l.id === d.ouLocationId);
  const people = setup.people.filter((p: any) => !loc || (p.orgIds ?? [p.orgId]).some((o: any) => o == null || o === loc.orgId));
  // v46e point 4.2: warn when the person picked is on none of this supplier's approval-matrix rows for the OU
  const mxp: number[] = loc ? setup.matrixPeople?.[String(loc.orgId)] ?? [] : [];
  const unusual = !poMode && !!d.requesterId && mxp.length > 0 && !mxp.includes(Number(d.requesterId));
  const usualPick = loc && setup.usual?.[String(d.ouLocationId)] === Number(d.requesterId);
  const allChecks: any[] = srvChecks ?? pv?.checks ?? [];
  const failList = allChecks.filter((c: any) => c.result === 'FAIL'); const warnList = allChecks.filter((c: any) => c.result === 'WARN');
  const issues = [...failList, ...warnList];
  // a failed check -> the part of the form it is about; the field is outlined for a moment
  const goTo = (c: any) => {
    const area = String(c.area ?? ''); const name = String(c.check ?? '');
    const id = area === 'Documents' || /document|LR|proof|certificate/i.test(name) ? 'sec-docs'
      : ['PO match', 'Agreement', 'DK references', 'Lines'].includes(area) || /line|HSN|rate|GRN/i.test(name) ? 'sec-lines'
      : ['Header', 'Duplicates', 'GST', 'Supplier', 'Form', 'Routing', 'Dates'].includes(area) || /invoice|date|GSTIN|number|supplier/i.test(name) ? 'sec-header' : 'sec-checks';
    const el = document.getElementById(id); if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' }); el.classList.add('flash-bad'); setTimeout(() => el.classList.remove('flash-bad'), 2400); setShowAll(false);
  };
  const fails = (pv?.checks ?? []).filter(c => c.result === 'FAIL').length;
  // a PO line without its GRN yet can still be saved as a draft (the portal e-mails the supplier when the GRN is created)
  const poRev = poMode && !!pv?.po?.underRevision;   // v46g point 10b: PO under revision - save only
  const grnOnly = poMode && fails > 0 && (pv?.checks ?? []).filter(c => c.result === 'FAIL').every((c: any) => c.check === 'GRN created and linked' || c.area === 'Documents');
  const pickPoLine = (n: number, id: string) => {
    const o = pv?.po?.lines?.find((x: any) => String(x.poLineLocationId) === id);
    setD((x: any) => ({ ...x, lines: x.lines.map((l: any, i: number) => i !== n ? l : { ...l, poLineLocationId: id ? Number(id) : null, grnPick: '',
      ...(o ? { description: l.description || o.item || '', rate: l.rate && l.rate !== '0' ? l.rate : String(o.price ?? ''), hsnSac: l.hsnSac || o.hsnSac || '', uom: l.uom || o.uom || '',
        gstRate: o.gstPct != null && (!l.gstRate || l.gstRate === '0') ? String(o.gstPct) : l.gstRate } : {}) }) }));
  };
  const onFile = async (f: File) => { const u = await fileToUpload(f); setFile({ ...u, url: URL.createObjectURL(f) }); };
  // v46i (3.42 pt 2): a saved invoice whose file was not kept (saved before v46g): attach the file again, then read it again
  const readAgain = async () => {
    if (!file?.base64) return;
    setRereadBusy(true); setMsg(null);
    try {
      const r = await api('/api/reading', { purpose: 'INVOICE', file: { fileName: file.fileName, mime: file.mime, base64: file.base64 } });
      prefilled.current = false; setReading(null); setFile(f => f ? { ...f, readingId: r.id } : f); setReadingId(Number(r.id));
    } catch (e: any) { setMsg({ t: 'err', s: e.message }); } finally { setRereadBusy(false); }
  };
  const submit = async (saveAs?: 'DRAFT') => {
    setBusy(true); setMsg(null);
    try {
      const r = edit ? await api(`/api/supplier/invoices/${edit.id}`, { draft: body, saveAs, file: file ? { fileName: file.fileName, mime: file.mime, base64: file.base64 } : undefined, supporting: supp }, 'PUT')
                     : await api(via ? `${via}/submit` : '/api/supplier/invoices', { draft: body, saveAs, file: file && file.base64 && !(via || (readingId && preset && file.readingId === preset.readingId && file.fileName === preset.fileName)) ? { fileName: file.fileName, mime: file.mime, base64: file.base64 } : undefined, supporting: supp });
      setMsg({ t: 'ok', s: poMode ? (r.status === 'DRAFT' ? `Saved as draft ${r.ref}. The portal e-mails you when Dorf Ketal creates the GRN; then submit it from My invoices.`
        : `Submitted as ${r.ref}. It goes to Dorf Ketal Accounts Payable for the PO / GRN match; follow it under My invoices.`) : via ? `Bill ${r.ref} created for the supplier. It goes to ${r.requester ?? 'the approver'} for approval.` : `Submitted as ${r.ref}. It goes to ${r.requester ?? 'Dorf Ketal'} for approval; follow it under My invoices.` });
      await dr.done(); done?.(r.id, r.ref);
    } catch (e: any) {
      setMsg({ t: 'err', s: e.message });
      const cs = (e as any).data?.checks ?? (e as any).checks;
      if (Array.isArray(cs)) { setSrvChecks(cs); const f = cs.find((c: any) => c.result === 'FAIL'); if (f) setTimeout(() => goTo(f), 50); }
    } finally { setBusy(false); }
  };
  const credit = ['Credit Note', 'Debit Note'].includes(d.docType);
  const readEmpty = reading?.status === 'FAILED' || (reading?.status === 'DONE' && !reading?.result?.invoice_number && !reading?.result?.total_amount);
  const mineSaved = dr.list.filter(x => !edit && (!file || !x.data.file || x.data.file === file.fileName));
  return <>
    {onBack && <div className="crumb"><button className="btn ghost sm" onClick={onBack}>← Invoices to submit</button></div>}
    <div className="head"><div><h1>{edit ? `${edit.status === 'DRAFT' ? 'Draft invoice' : 'Correct invoice'} ${edit.invoiceNum}` : 'Check invoice details'}</h1>
      <p className="sub">{edit ? (edit.status === 'DRAFT' ? 'Pick the GRN on each line once Dorf Ketal has received the goods, then submit.' : 'Correct the invoice and submit it again.') : readingId && supplierView ? <>Check each field against your invoice and tick <span className="mustc">CONFIRM</span> on the main fields. Changes you make are logged.</> : readingId ? <>Read by the portal from the file. Check each field against the image and tick <span className="mustc">CONFIRM</span> on the main fields; the label next to each field shows where its value came from (key below). Changes you make are logged.</> : 'Check the header and lines against the image of your invoice and type what is printed. Non-PO invoice: it goes to the Dorf Ketal person who used the service, then to Accounts Payable. The checks run as you type; changes are logged.'}</p>
      {!supplierView && readingId && <SrcKey />}
      {!supplierView && reading?.status === 'DONE' && !showRead && <button className="btn sm" onClick={() => setShowRead(true)}>Show the reading</button>}</div>
      {onDiscard && <button className="btn ghost" onClick={onDiscard}>Discard</button>}</div>
    {edit?.note && <div className="note warn"><b>Query from Dorf Ketal:</b> {edit.note}</div>}
    {/* already submitted / booked (Mitesh 25-Nov): shown first, with Discard, not lost in the checks list */}
    {(d as any).readTotal && Math.abs(lt.total - (d as any).readTotal) >= 0.01 && <div className="msg warn">The total worked out from the lines is <b>{inr(lt.total)}</b>; the total printed on the bill reads <b>{inr((d as any).readTotal)}</b>. Check the lines, GST rates and round-off against the bill before you submit.</div>}
    {pvErr && <div className="msg err">The portal could not check this bill: {pvErr}. Correct the value and the checks run again.</div>}
    {(() => { const dup = pv?.checks?.find((c: any) => c.area === 'Duplicates' && c.result === 'FAIL');
      return dup ? <div className="msg err prow between"><span><b>This invoice is already with Dorf Ketal:</b> {dup.message}. Do not submit it again.</span>
        {onDiscard && <button className="btn danger sm" onClick={onDiscard}>Discard this file</button>}</div> : null; })()}
    {(() => { const bad = pv?.checks?.filter((c: any) => (c.check === 'Document type' || c.check === 'GSTIN of the bill') && c.result === 'FAIL') ?? [];
      return bad.length ? <div className="msg err prow between"><span>{bad.map((b: any) => <div key={b.check}>{b.message}</div>)}</span>
        {onDiscard && bad.some((b: any) => b.check === 'Document type') && <button className="btn danger sm" onClick={onDiscard}>Discard this file</button>}</div> : null; })()}
    {noFile && <div className="msg warn prow between"><span>This saved invoice has no file kept with it. Attach the invoice file again{file?.base64 ? '' : ' below'}{file?.base64 ? ', then read it again to fill the fields from it' : ''}.</span>
      {file?.base64 && !readingId && <button className="btn sm" disabled={rereadBusy} onClick={readAgain}>{rereadBusy ? 'Starting…' : 'Read again'}</button>}</div>}
    {!supplierView && readingId && reading && ['QUEUED', 'READING'].includes(reading.status) && <div className="card proc"><div className="orb" aria-hidden="true" /><div><b>Reading your invoice…</b>
      <div className="hint small">E-invoice QR, then the text of the PDF, then AI for scans. You can start checking the image meanwhile; the fields fill in when the reading is done.</div></div></div>}
    {supplierView && readingId && reading && ['QUEUED', 'READING'].includes(reading.status) && <div className="msg info">Reading your invoice…</div>}
    {supplierView ? (readEmpty && <div className="msg warn">Please fill in the details from your invoice.</div>)
      : reading?.status === 'FAILED' && <div className="msg warn">The file could not be read automatically ({reading.error}). Please type the details.</div>}
    {!supplierView && reading?.status === 'DONE' && showRead && <ReadingPanel r={reading} onClose={() => setShowRead(false)} />}
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="split inv">
      <div className="side-col">
        <div className="drop"><p>{file ? file.fileName : edit?.docs?.length ? `${edit.docs[0].file_name} (attached)` : 'Attach the invoice PDF or image'}</p>
          <label className="btn sm">{file || edit?.docs?.length ? 'Replace file' : 'Choose file'}<input type="file" hidden accept=".pdf,.jpg,.jpeg,.png" onChange={e => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} /></label>
          <p className="hint">PDF, JPG or PNG, up to the size limit Finance sets.</p></div>
        <Viewer src={file?.url ?? (edit?.docs?.length ? `/api/invoices/docs/${edit.docs[0].id}` : null)} mime={file?.mime ?? edit?.docs?.[0]?.mime} name={file?.fileName} />
        <div className="card" id="sec-docs"><h3>Supporting documents</h3><p className="hint">Timesheet, delivery proof, agreement, work completion certificate: whatever Dorf Ketal needs for this kind of bill.</p>
          {/* v47e (3.68 point 4): a required document that is already on the invoice itself (LR, proof of delivery, e-way bill) is ticked, not attached again */}
          {(() => { const on: string[] = d.docsOnInvoice ?? []; const req = (pv?.checks ?? []).filter((c: any) => c.area === 'Documents' && c.check !== 'Invoice copy' && (c.result !== 'PASS' || on.includes(c.check)) && !supp.some(x => x.docName === c.check));
            return req.length ? <div className="small" style={{ margin: '6px 0 10px' }}><b>Required for this bill:</b>{req.map((c: any) => <div key={c.check} className="prow">
              <span style={{ minWidth: 220 }}>{c.check}</span><label className="mustc"><input type="checkbox" checked={on.includes(c.check)}
                onChange={e => set('docsOnInvoice', e.target.checked ? [...on, c.check] : on.filter(x => x !== c.check))} /> Shown on the invoice itself</label></div>)}
              <div className="hint">Tick only if the document is printed on or part of the invoice file; Dorf Ketal sees who ticked it.</div></div> : null; })()}
          {supp.map((x, i) => <div key={i} className="prow between small"><span>{x.docName}: {x.fileName}</span><button className="btn sm ghost" aria-label={`Remove ${x.docName}`} onClick={() => setSupp(supp.filter((_, j) => j !== i))}>×</button></div>)}
          <div className="prow" style={{ gap: 8, marginTop: 6 }}><input placeholder="Document name, e.g. Timesheet" value={suppName} onChange={e => setSuppName(e.target.value)} style={{ flex: 1 }} />
            <label className={`btn sm ${suppName.trim() ? '' : 'disabled'}`}>Attach<input type="file" hidden disabled={!suppName.trim()} accept=".pdf,.jpg,.jpeg,.png" onChange={async e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) { const u = await fileToUpload(f); setSupp(s => [...s, { ...u, docName: suppName.trim() }]); setSuppName(''); } }} /></label></div></div>
      </div>
      <div className="side-col">
        <div className="card" id="sec-header"><h3>Header</h3><div className="form" style={{ marginTop: 10 }}>
          {!via && <Field label="Invoice against" req hint={poMode ? 'Goods or services on a Dorf Ketal PO: pick the PO line and GRN on each line. It goes to Accounts Payable.' : 'No PO: it goes to the Dorf Ketal person who used the service, then to Accounts Payable.'}>
            <Select placeholder={null} value={poMode ? 'PO' : 'NONPO'} onChange={v => set('kind', v)} options={[{ value: 'PO', label: 'Dorf Ketal PO' }, { value: 'NONPO', label: 'No PO (non-PO invoice)' }]} /></Field>}
          {poMode && <Field label="PO number" req hint={pv?.po ? `PO ${pv.po.poNumber}: ${pv.po.lines.length} open line(s)` : 'The Dorf Ketal PO printed on your invoice (see My POs & GRNs).'}>
            <input value={d.poNumber ?? ''} maxLength={30} onChange={e => set('poNumber', e.target.value.trim())} /></Field>}
          <Field label="Invoice type" req><Select placeholder={null} value={d.docType} onChange={v => set('docType', v)} options={setup.docTypes} /></Field>
          <Field label={lbl('Invoice number', 'invoiceNum')} req><input value={d.invoiceNum} maxLength={30} onChange={e => set('invoiceNum', e.target.value)} /></Field>
          <Field label={lbl('Invoice date', 'invoiceDate')} req><input type="date" value={d.invoiceDate} onChange={e => set('invoiceDate', e.target.value)} /></Field>
          <Field label="Reverse charge" hint="Yes only when Dorf Ketal pays the GST (no GST on your invoice)."><Select placeholder={null} value={d.reverseCharge ? 'Yes' : 'No'} onChange={v => set('reverseCharge', v === 'Yes')} options={['No', 'Yes']} /></Field>
          <Field label={lbl('Your GSTIN on the invoice', 'supplierGstin')} req><Select value={d.supGstSiteId ? String(d.supGstSiteId) : ''} onChange={v => set('supGstSiteId', v ? Number(v) : null)} options={setup.gstSites.map((g: any) => ({ value: String(g.id), label: g.label }))} /></Field>
          <Field label={lbl('Dorf Ketal GSTIN / location billed', 'dkGstin')} req hint={!setup.gstSites?.some((g: any) => /^\d{2}[A-Z]{5}\d{4}[A-Z]/.test(String(g.label))) ? 'Not GST registered: pick the Dorf Ketal location you served – it decides the company and location in Oracle' : undefined}><Select value={d.ouLocationId ? String(d.ouLocationId) : ''} onChange={v => { set('ouLocationId', v ? Number(v) : null);
            // v46e point 4.2: propose the person on the last bill for this location that went through cleanly
            const u = v ? setup.usual?.[v] : null; if (u && !d.requesterId && !poMode) set('requesterId', u); }} options={setup.locations.map((l: any) => ({ value: String(l.id), label: l.label }))} /></Field>
          {!poMode && <div className={!d.ouLocationId && !d.requesterId ? 'locked' : undefined}><Field label="Dorf Ketal person who used the service" req hint={!d.ouLocationId && !d.requesterId ? 'Pick the Dorf Ketal GSTIN / location billed first: the list shows the people of that location.' : 'The invoice goes to this person for approval.'}>
            <Combo disabled={!d.ouLocationId && !d.requesterId} placeholder={!d.ouLocationId && !d.requesterId ? 'Pick the location billed first' : undefined}
              items={people.map((p: any) => ({ value: String(p.id), label: `${p.name}${p.unit ? ` · ${p.unit}` : ''}` }))} value={d.requesterId ? String(d.requesterId) : ''}
              emptyText="No Dorf Ketal approver for this location yet; ask your Dorf Ketal contact" onPick={v => set('requesterId', v ? Number(v) : null)} />
            {usualPick && !unusual && <span className="hint">Filled from your last bill for this location – change it if this bill is for someone else.</span>}
            {unusual && <div className="small" style={{ color: 'var(--warn)', marginTop: 4 }}>⚠ This person does not usually approve your bills for this location. Are you sure? A bill sent to the wrong person comes back and is delayed.</div>}</Field></div>}
          <Field label="IRN (e-invoice)" hint="From the QR code, if your invoice is an e-invoice."><input value={d.irn ?? ''} maxLength={64} onChange={e => set('irn', e.target.value)} /></Field>
          {!poMode && <Field label="PO number" hint="Dorf Ketal purchase order number, if the invoice quotes one."><input value={d.poNumber ?? ''} maxLength={30} onChange={e => set('poNumber', e.target.value)} /></Field>}
          <Field label="E-way bill no."><input value={d.ewayBill ?? ''} maxLength={20} onChange={e => set('ewayBill', e.target.value)} /></Field>
          <Field label="Ack no. (e-invoice)"><input value={d.ackNo ?? ''} maxLength={30} onChange={e => set('ackNo', e.target.value)} /></Field>
          <Field label="Ack date"><input type="date" value={d.ackDate ?? ''} onChange={e => set('ackDate', e.target.value)} /></Field>
          <Field label="Currency"><Select placeholder={null} value={d.currency || 'INR'} onChange={v => set('currency', v)} options={['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD', 'JPY', 'CNY']} /></Field>
          {d.currency && d.currency !== 'INR' && <Field label="Supplier country" req><input value={d.supplierCountry ?? ''} maxLength={60} onChange={e => set('supplierCountry', e.target.value)} /></Field>}
          {d.dkInternalRef && <Field label="Dorf Ketal reference on the copy" hint="A Dorf Ketal stamp found on the file; kept apart from your invoice number."><input readOnly className="ro" value={d.dkInternalRef} /></Field>}
          {credit && <><Field label="Original invoice number" hint="If you have it; Dorf Ketal links it otherwise"><input value={d.origInvoiceNum ?? ''} onChange={e => set('origInvoiceNum', e.target.value)} /></Field>
            <Field label="Original invoice date"><input type="date" value={d.origInvoiceDate ?? ''} onChange={e => set('origInvoiceDate', e.target.value)} /></Field></>}
          <Field full label="Description" hint="What the invoice is for (shown to Dorf Ketal)."><input value={d.description ?? ''} maxLength={200} onChange={e => set('description', e.target.value)} /></Field>
        </div></div>
        <div className="card" id="sec-lines"><div className="sec-title"><h3>Lines</h3><button className="btn sm" onClick={() => set('lines', [...d.lines, newLine()])}>+ Add line</button></div>
          <div className="wrap"><table className="tbl lines"><thead><tr><th>#</th><th>Description</th><th>HSN / SAC</th><th className="num">Qty</th><th>UOM</th><th className="num">Rate</th><th className="num">Taxable</th><th>GST</th><th>%</th><th className="num">GST amt</th><th /></tr></thead>
            <tbody>{d.lines.map((l: Line, n: number) => { const c = lc[n]; return <Fragment key={n}><tr><td>{n + 1}{lineRefs(l) && !l.showRefs && <span title={lineRefs(l)} className="src">refs</span>}</td>
              <td><input aria-label={`Description ${n + 1}`} title={l.description} style={{ minWidth: 220 }} value={l.description} onChange={e => setL(n, 'description', e.target.value)} /></td>
              <td><input aria-label={`HSN / SAC ${n + 1}`} className="mono" style={{ width: 86 }} value={l.hsnSac} onChange={e => setL(n, 'hsnSac', e.target.value.replace(/\D/g, ''))} /></td>
              <td><input aria-label={`Quantity ${n + 1}`} inputMode="decimal" style={{ width: 56 }} value={l.qty} onChange={e => setL(n, 'qty', e.target.value)} /></td>
              <td><input aria-label={`UOM ${n + 1}`} title={l.uom} style={{ width: 96 }} value={l.uom} onChange={e => setL(n, 'uom', e.target.value)} /></td>
              <td><input aria-label={`Rate ${n + 1}`} inputMode="decimal" style={{ width: 90 }} value={l.rate} onChange={e => setL(n, 'rate', e.target.value)} /></td>
              <td className="num">{inr(c?.taxable ?? 0)}</td>
              <td style={{ minWidth: 150 }}><Select placeholder={null} value={l.gstType} onChange={v => setL(n, 'gstType', v)} options={setup.gstTypes} /></td>
              <td><input aria-label={`GST rate ${n + 1}`} inputMode="decimal" style={{ width: 56 }} disabled={l.gstType === 'NONE'} value={l.gstType === 'NONE' ? '0' : l.gstRate} onChange={e => setL(n, 'gstRate', e.target.value)} /></td>
              <td className="num">{inr(c?.gstAmount ?? 0)}</td>
              <td style={{ whiteSpace: 'nowrap' }}><button className="btn sm ghost" aria-expanded={!!l.showRefs} onClick={() => setR(n, 'showRefs', !l.showRefs)}>{l.showRefs ? 'Refs ▴' : 'Refs ▾'}</button>
                {d.lines.length > 1 && <button className="btn sm ghost" aria-label={`Remove line ${n + 1}`} onClick={() => set('lines', d.lines.filter((_: any, i: number) => i !== n))}>×</button>}</td></tr>
              {poMode && <tr className="dt-sub"><td colSpan={11}><div className="prow" style={{ gap: 12, flexWrap: 'wrap' }}>
                <label className="small">PO line <select aria-label={`PO line ${n + 1}`} style={{ width: 'auto', minWidth: 260 }} value={(l as any).poLineLocationId ? String((l as any).poLineLocationId) : ''} onChange={e => pickPoLine(n, e.target.value)}>
                  <option value="">{pv?.po ? 'Pick the PO line' : 'Enter the PO number first'}</option>
                  {(pv?.po?.lines ?? []).map((o: any) => <option key={o.poLineLocationId} value={String(o.poLineLocationId)}>{o.lineNum}{o.shipmentNum > 1 ? `.${o.shipmentNum}` : ''} · {o.item} · {o.uom} @ {o.price}</option>)}</select></label>
                {(l as any).poLineLocationId && <label className="small">GRN <select aria-label={`GRN ${n + 1}`} style={{ width: 'auto', minWidth: 240 }} value={(l as any).grnPick ?? ''} onChange={e => setR(n, 'grnPick' as any, e.target.value)}>
                  <option value="">{(pv?.candidates?.[n + 1] ?? []).length ? 'Let the portal pick' : 'No GRN yet (save as draft)'}</option>
                  {(pv?.candidates?.[n + 1] ?? []).map((g: any) => <option key={g.shipmentLineId} value={String(g.shipmentLineId)}>{g.receiptNum} · {fmtD(g.receiptDate)} · {g.available} available</option>)}</select></label>}
                {(pv?.links ?? []).filter((k: any) => k.lineNo === n + 1).length > 0 && <span className="small hint">Linked: {(pv?.links ?? []).filter((k: any) => k.lineNo === n + 1).map((k: any) => `${k.receiptNum} (${k.qty})`).join(', ')}</span>}
              </div></td></tr>}
              {l.showRefs && <tr className="dt-sub"><td colSpan={11}><b className="small">Line {n + 1} references</b>{lineRefs(l) && <span className="small"> · {lineRefs(l)}</span>}
            <div className="form4" style={{ marginTop: 8 }}>
              <div className="span2"><Field label="Dorf Ketal sales / GST / custom / commercial invoice no."><input value={l.salesDocNo ?? ''} maxLength={200} placeholder="Freight outward, export, detention – several: comma" onChange={e => setR(n, 'salesDocNo', e.target.value)} /></Field></div>
              <Field label="Shipment document"><Select value={l.importRefType ?? ''} onChange={v => setR(n, 'importRefType', v)} options={[{ value: 'SB', label: 'Shipping bill (export)' }, { value: 'BOE', label: 'Bill of entry (import)' }, { value: 'BL', label: 'Bill of lading' }, { value: 'AWB', label: 'Air waybill' }, { value: 'SHIPMENT', label: 'Dorf Ketal import shipment no. (Oracle)' }, { value: 'CONSIGNMENT', label: 'Dorf Ketal shipment ref.' }]} /></Field>
              <Field label="Shipment document no."><input value={l.importRef ?? ''} maxLength={120} onChange={e => setR(n, 'importRef', e.target.value)} /></Field>
              <Field label="Container no."><input value={l.containerNo ?? ''} maxLength={120} onChange={e => setR(n, 'containerNo', e.target.value.toUpperCase())} /></Field>
              <Field label="Consignment no."><input value={l.consignmentNo ?? ''} maxLength={60} placeholder="e.g. 504346" onChange={e => setR(n, 'consignmentNo', e.target.value.toUpperCase())} /></Field>
              <Field label="LR / consignment note no."><input value={l.lrNo ?? ''} maxLength={120} onChange={e => setR(n, 'lrNo', e.target.value)} /></Field>
              <Field label="Vehicle no."><input value={l.vehicleNo ?? ''} maxLength={120} onChange={e => setR(n, 'vehicleNo', e.target.value.toUpperCase())} /></Field>
              <Field label="E-way bill no."><input value={l.ewayBill ?? ''} maxLength={120} onChange={e => setR(n, 'ewayBill', e.target.value)} /></Field>
              <Field label="Dorf Ketal employee" hint="Travel / hotel: the traveller (employee master)"><Lov set="employee_code" value={l.employeeCode ?? null} showCode={false} onPick={(c, i) => { setR(n, 'employeeCode', c ?? ''); if (i) setR(n, 'travellerName', String(i.meaning).replace(/ \([^)]*\)$/, '')); }} /></Field>
              <Field label="Traveller / guest name"><input value={l.travellerName ?? ''} maxLength={80} onChange={e => setR(n, 'travellerName', e.target.value)} /></Field>
              <Field label="Period (month)" hint="Rent, storage, monthly services"><input type="month" value={l.period ?? ''} onChange={e => setR(n, 'period', e.target.value)} /></Field>
              {!supplierView && <>
                <Field label="Lane from" hint="Dorf Ketal only"><input value={l.laneFrom ?? ''} maxLength={80} onChange={e => setR(n, 'laneFrom', e.target.value)} /></Field>
                <Field label="Lane to"><input value={l.laneTo ?? ''} maxLength={80} onChange={e => setR(n, 'laneTo', e.target.value)} /></Field>
                <Field label="Vehicle / container type"><input value={l.vehicleType ?? ''} maxLength={60} placeholder="16 MT, Tempo, 40' …" onChange={e => setR(n, 'vehicleType', e.target.value)} /></Field>
                <Field label="Carrier (on the LR)"><input value={l.carrier ?? ''} maxLength={120} onChange={e => setR(n, 'carrier', e.target.value)} /></Field>
                <Field label="Hazardous"><Select value={l.hazardous == null ? '' : l.hazardous ? 'Y' : 'N'} onChange={v => setR(n, 'hazardous', v === '' ? null : v === 'Y')} options={[{ value: 'Y', label: 'HAZ' }, { value: 'N', label: 'Non HAZ' }]} /></Field>
                <Field label="Trips / containers"><input inputMode="decimal" value={l.trips ?? ''} onChange={e => setR(n, 'trips', e.target.value)} /></Field></>}
              <Field label="Pass-through (no GST)"><label className="chk"><input type="checkbox" checked={!!l.reimbursement} onChange={e => setD((x: any) => ({ ...x, lines: x.lines.map((y: Line, i: number) => i === n ? { ...y, reimbursement: e.target.checked, gstType: e.target.checked ? 'NONE' : y.gstType } : y) }))} /> Reimbursement at actual</label></Field>
            </div></td></tr>}</Fragment>; })}</tbody></table></div>
          <dl className="kv kv2" style={{ marginTop: 10 }}>
            <div><dt>Taxable value {tag('taxable')}</dt><dd>{inr(lt.taxable)}</dd></div><div><dt>GST {tag('gst')}</dt><dd>{inr(lt.gst)}</dd></div>
            <div><dt>Round off</dt><dd><input aria-label="Round off" inputMode="decimal" style={{ width: 90 }} value={d.roundOff} onChange={e => set('roundOff', e.target.value)} /></dd></div>
            <div><dt><b>Invoice total</b> {tag('total')}</dt><dd><b>{inr(lt.total)}</b>{reading?.result?.total_amount != null && Math.abs(Number(reading.result.total_amount) - lt.total) > 1 && <div className="small" style={{ color: 'var(--warn)' }}>File shows {inr(reading.result.total_amount)}</div>}</dd></div></dl></div>
        <div className="card" id="sec-checks"><div className="sec-title"><h3>Checks before submit</h3><Pill k={pillKind(worst(pv?.checks ?? []))}>{fails ? `${fails} to fix` : 'Ready'}</Pill></div><CheckTable checks={[...(pv?.checks ?? [])].sort((a: any, b: any) => (a.area === 'Duplicates' && a.result === 'FAIL' ? -1 : 0) - (b.area === 'Duplicates' && b.result === 'FAIL' ? -1 : 0)
          || ({ FAIL: 0, WARN: 1, PASS: 2, INFO: 3 } as any)[a.result] - ({ FAIL: 0, WARN: 1, PASS: 2, INFO: 3 } as any)[b.result])} /></div>
        {/* v47g (3.70 / 3.71 point 2b, Option A): the action bar stays at the bottom of the screen; failed checks show in it as links to their part of the form */}
        <div className="submitbar">
          {showAll && <div className="submitbar-list" role="region" aria-label="Checks to look at before you submit">
            <div className="prow between"><b>Checks to look at before you submit</b><button className="btn sm ghost" onClick={() => setShowAll(false)}>Close ▾</button></div>
            <table className="tbl compact"><tbody>{issues.map((c: any, i: number) => <tr key={i} className={c.result === 'FAIL' ? 'bad' : 'warn'}>
              <td><Pill k={c.result === 'FAIL' ? 'bad' : 'warn'}>{c.result}</Pill></td><td><b>{c.check}</b></td><td>{c.detail}</td>
              <td><button className="btn sm ghost" onClick={() => goTo(c)}>Go to field</button></td></tr>)}</tbody></table>
            <p className="small hint">Failed checks stop Submit. Warnings go with the invoice to Dorf Ketal Finance.</p></div>}
          <div className={`submitbar-row ${failList.length || msg?.t === 'err' ? 'stopped' : ''}`}>
            {failList.length > 0 ? <span className="prow" style={{ gap: 8, flexWrap: 'wrap' }}><b className="bad-text">{msg?.t === 'err' ? 'Submit stopped' : 'Fix before submit'} – {failList.length} check{failList.length > 1 ? 's' : ''} failed:</b>
                {failList.slice(0, 4).map((c: any, i: number) => <button key={i} className="chip bad" onClick={() => goTo(c)}>{c.check} ↗</button>)}
                {issues.length > Math.min(4, failList.length) && <button className="linkbtn" onClick={() => setShowAll(true)}>{issues.length - Math.min(4, failList.length) > 0 ? `+ ${issues.length - Math.min(4, failList.length)} more · ` : ''}show all</button>}</span>
              : msg?.t === 'err' ? <span className="bad-text"><b>Not submitted:</b> {msg.s}</span>
              : <span className="hint">{warnList.length ? <>{warnList.length} warning{warnList.length > 1 ? 's' : ''} go with the invoice · <button className="linkbtn" onClick={() => setShowAll(true)}>show</button></> : null}</span>}
          <span className="hint" style={{ display: 'none' }}>{poRev ? 'PO is currently under revision and approval. Save your invoice now; you can submit it once the updated PO is confirmed (we will e-mail you).' : grnOnly ? 'A line has no GRN yet: save it as a draft. The portal e-mails you when the GRN is created.' : fails ? 'Fix the failed checks to submit.' : 'Warnings go with the invoice to Dorf Ketal Finance.'}</span>
          <span className="prow" style={{ gap: 8 }}>{(() => {
            // v48l (tracker row 64, Mitesh 31-Dec 20:23 "ok"): Cancel goes back like ← Back; it asks first only when something was changed
            const reset = () => { setD(init0.current); setFile(preset ?? null); setSupp([]); setConfirmed([]); setMsg(null); dr.setId(null); };
            const leave = onCancel ?? onBack;
            if (!leave) return <button className="btn ghost" disabled={busy} onClick={reset}>Cancel</button>;
            const changed = JSON.stringify(d) !== JSON.stringify(init0.current) || supp.length > 0 || (file?.fileName ?? null) !== (preset?.fileName ?? null);
            return changed ? <ConfirmAction label="Cancel" question="Leave without saving what you changed?" yesLabel="Leave" disabled={busy} onConfirm={() => { reset(); leave(); }} />
              : <button className="btn ghost" disabled={busy} onClick={leave}>Cancel</button>;
          })()}
          {via && !edit && <button className="btn ghost" disabled={busy} onClick={saveItem}>Save</button>}
          {!via && !edit && !poMode && <button className="btn ghost" disabled={busy} onClick={() => dr.save(`${d.invoiceNum || 'No invoice number yet'}${file ? ` · ${file.fileName}` : ''}`, { d, file: file?.fileName ?? null },
            file ? (file.readingId ? { readingId: file.readingId } : { file: { fileName: file.fileName, mime: file.mime, base64: file.base64 } }) : undefined)}>Save</button>}
          {poMode && (!edit || edit.status === 'DRAFT') && <button className="btn ghost" disabled={busy || (fails > 0 && !grnOnly && !poRev)} onClick={() => submit('DRAFT')}>Save as draft</button>}
          <button className="btn primary" disabled={busy || fails > 0} onClick={() => submit()}>{busy ? (busySec >= 4 ? `Submitting… (${busySec} s)` : 'Submitting…') : edit && edit.status !== 'DRAFT' ? 'Submit again' : 'Submit invoice'}</button></span></div></div>
        {(poRev || grnOnly) && <div className="note warn small">{poRev ? 'PO is currently under revision and approval. Save your invoice now; you can submit it once the updated PO is confirmed (we will e-mail you).' : 'A line has no GRN yet: save it as a draft. The portal e-mails you when the GRN is created.'}</div>}
        {via ? itemNote && <div className="small">{itemNote}</div> : dr.note && <div className="small">{dr.note}</div>}
        {!via && mineSaved.length > 0 && <DraftList d={{ ...dr, list: mineSaved }} what="invoice" onOpen={x => setD(x.d)} />}
      </div>
    </div>
  </>;
}

// ------------------------------------------------------------------ Supplier: Submit invoice (prototype vupload, v41)
/** Step 1: drop one or several invoice files. Step 2: each file is checked and submitted on its own page (Check invoice details),
 *  then the next one opens. Mitesh 23-Nov: "it can have multiple invoices also". */
export function UploadInvoices({ done }: { done: () => void }) {
  type Q = { key: number; file: Up; state: 'TO_CHECK' | 'SUBMITTED'; ref?: string; saved?: { id: number; d: any } };
  // v46g point 8: saved, not sent invoices on this page (also a tab in My invoices); the file comes back with the saved values
  const saved = useDrafts<{ d: any; file: string | null }>('invoice');
  const openSaved = async (x: Draft<{ d: any; file: string | null }>) => {
    setErr('');
    let f: Up | null = null;
    try {
      const r = await api<any>(`/api/drafts/${x.id}/file`);
      const bin = Uint8Array.from(atob(r.base64), ch => ch.charCodeAt(0));
      f = { fileName: r.fileName, mime: r.mime, base64: r.base64, url: URL.createObjectURL(new Blob([bin], { type: r.mime })), readingId: r.readingId ?? undefined };
    } catch { setErr(`"${x.title}" has no file kept with it: open it and attach the invoice file again.`); }
    const key = seq.current++;
    setQueue(q => [...q, { key, file: f ?? { fileName: x.data.file ?? 'Attach the file', mime: '', base64: '', url: '' }, state: 'TO_CHECK', saved: { id: x.id, d: x.data.d } }]);
    setOpen(key);
  };
  const [queue, setQueue] = useState<Q[]>([]); const [open, setOpen] = useState<number | null>(null); const [drag, setDrag] = useState(false);
  // v46i (3.42 pt 5): reading state per file - the supplier sees only "Reading…" and then an active Check & submit button
  const [rstate, setRstate] = useState<Record<number, string>>({});
  useEffect(() => {
    const ids = queue.filter(x => x.state === 'TO_CHECK' && x.file.readingId && !['DONE', 'FAILED'].includes(rstate[x.file.readingId!] ?? '')).map(x => x.file.readingId!);
    if (!ids.length) return;
    const t = setTimeout(async () => {
      const next: Record<number, string> = {};
      for (const id of ids) { try { next[id] = (await api<any>(`/api/reading/${id}`)).status; } catch { /* try again */ } }
      setRstate(r => ({ ...r, ...next }));
    }, 1500);
    return () => clearTimeout(t);
  }, [queue, rstate]);
  const reading = (x: Q) => !!x.file.readingId && !['DONE', 'FAILED'].includes(rstate[x.file.readingId] ?? '');
  const [err, setErr] = useState('');
  const [booked, setBooked] = useState<any[] | null>(null);   // invoices a credit / debit note can adjust (prototype)
  useEffect(() => { api<any[]>('/api/supplier/invoices').then(r => setBooked(r.filter(x => ['IN_ORACLE', 'PAID', 'PART_PAID'].includes(x.status) && !/credit|debit/i.test(String(x.doc_type ?? ''))))).catch(() => setBooked([])); }, []);
  const seq = useRef(1);
  const add = async (files: FileList | File[]) => {
    setErr('');
    const ok: Q[] = [];
    for (const f of Array.from(files)) {
      if (!/\.(pdf|jpe?g|png)$/i.test(f.name)) { setErr(`${f.name}: only PDF, JPG or PNG`); continue; }
      const u = await fileToUpload(f);
      // v42: reading starts at once in the background; the check page fills in when it is done
      let readingId: number | undefined;
      try { readingId = (await api('/api/reading', { purpose: 'INVOICE', file: { fileName: u.fileName, mime: u.mime, base64: u.base64 } })).id; } catch (e: any) { setErr(`${f.name}: ${e.message}`); }
      ok.push({ key: seq.current++, file: { ...u, url: URL.createObjectURL(f), readingId }, state: 'TO_CHECK' });
    }
    setQueue(q => [...q, ...ok]);
  };
  useEffect(() => {                                  // v46g point 8: "Open" in My invoices › Saved, not sent
    let id: number | null = null; try { id = Number(sessionStorage.getItem('dkap:openDraft')) || null; sessionStorage.removeItem('dkap:openDraft'); } catch { /* ignore */ }
    if (!id) return;
    api<any[]>('/api/drafts?form=invoice').then(l => { const x = l.find(y => y.id === id); if (x) openSaved(x); }).catch(() => {});
  }, []);
  const cur = queue.find(x => x.key === open);
  // v46g point 4: came from "Submit invoice for this GRN" on a PO page
  const [forGrn, setForGrn] = useState<{ po: string; grn: string } | null>(() => { try { return JSON.parse(sessionStorage.getItem('dkap:billGrn') ?? 'null'); } catch { return null; } });
  if (cur && cur.state === 'TO_CHECK') return <SubmitInvoice key={cur.key} preset={cur.file.base64 ? cur.file : undefined} saved={cur.saved}
    onBack={() => setOpen(null)}
    onDiscard={() => { setQueue(q => q.filter(x => x.key !== cur.key)); setOpen(null); }}
    done={(_id, ref) => {
      const next = queue.find(x => x.key !== cur.key && x.state === 'TO_CHECK');
      setQueue(q => q.map(x => x.key === cur.key ? { ...x, state: 'SUBMITTED', ref } : x));
      try { sessionStorage.removeItem('dkap:billGrn'); } catch { /* ignore */ } setForGrn(null);
      setOpen(next ? next.key : null); saved.reload();
    }} />;
  const left = queue.filter(x => x.state === 'TO_CHECK').length;
  return <>
    <div className="head"><div><h1>Submit invoice</h1><p className="sub">Upload your invoice PDF or image – one or several at once. You then check the header and lines of each against its image and submit it.</p></div></div>
    {err && <div className="msg err">{err}</div>}
    {forGrn && <div className="msg info">Your tax invoice for <b>GRN {forGrn.grn}</b> of PO <b className="mono">{forGrn.po}</b>: upload it below, then pick this GRN on the invoice line.{' '}
      <button className="btn ghost sm" onClick={() => { try { sessionStorage.removeItem('dkap:billGrn'); } catch { /* ignore */ } setForGrn(null); }}>Not this one</button></div>}
    <div className="card"><div className={`drop proto ${drag ? 'on' : ''}`} onDragOver={e => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
      onDrop={e => { e.preventDefault(); setDrag(false); add(e.dataTransfer.files); }}>
      <p>Drop invoice files here or</p>
      <label className="btn">Choose files<input type="file" hidden multiple accept=".pdf,.jpg,.jpeg,.png" onChange={e => { if (e.target.files) add(e.target.files); e.target.value = ''; }} /></label>
      <p className="hint" style={{ marginTop: 10 }}>PDF, JPG or PNG. One invoice per file (its supporting pages may be in the same file); several files at once are fine. You then check each invoice against its image and submit it.</p></div></div>
    {queue.length > 0 && <div className="card"><div className="sec-title"><h3>Invoices to submit</h3><span className="small">{left} to submit · {queue.length - left} submitted</span></div>
      <div className="wrap"><table className="tbl"><thead><tr><th>#</th><th>File</th><th>Status</th><th /></tr></thead>
        <tbody>{queue.map((x, i) => <tr key={x.key}><td>{i + 1}</td><td>{x.file.fileName}</td>
          <td>{x.state === 'SUBMITTED' ? <Pill k="ok">Submitted · {x.ref}</Pill> : reading(x) ? <span className="small" style={{ color: "var(--muted)" }}>Reading…</span> : null}</td>
          <td style={{ whiteSpace: 'nowrap' }}>{x.state === 'TO_CHECK' && <><button className="btn sm" disabled={reading(x)} onClick={() => setOpen(x.key)}>Check &amp; submit</button>{' '}
            <button className="btn ghost sm" onClick={() => setQueue(q => q.filter(y => y.key !== x.key))}>Remove</button></>}</td></tr>)}</tbody></table></div>
      {left === 0 && <div className="prow" style={{ marginTop: 8 }}><button className="btn ghost" onClick={done}>Go to My invoices</button></div>}</div>}
    <DraftList d={saved} what="invoice" onOpen={() => {}} openRow={openSaved} />
    <div className="card"><h3>Type of invoice</h3><p className="hint"><b>Against a Dorf Ketal PO:</b> on the check page choose "Dorf Ketal PO", enter the PO number and pick the PO line and GRN on each line; it goes to Accounts Payable for the PO / GRN match. Goods not received yet: save it as a draft.
      <b> No PO</b> (services, rent, freight, professional fees…): it goes to the Dorf Ketal person who used the service, then to Accounts Payable.</p></div>
    <div className="card"><h3>Credit notes and supplementary invoices</h3><p className="small">Upload them the same way and choose "Credit Note" or "Debit Note" as the type; you then pick the original invoice. A credit note reduces what Dorf Ketal owes you; a supplementary invoice (debit note) adds to it.</p>
      {booked === null ? null : booked.length ? <div className="wrap" style={{ marginTop: 8 }}><table className="tbl"><thead><tr><th>Booked invoice</th><th>Date</th><th className="num">Amount</th><th>Status</th></tr></thead>
        <tbody>{booked.slice(0, 8).map(b => <tr key={b.id}><td>{b.invoice_num}</td><td>{b.invoice_date ? fmtD(b.invoice_date) : ''}</td><td className="num">{inr(b.total ?? b.invoice_total)}</td><td>{b.statusLabel ?? b.status}</td></tr>)}</tbody></table>
        {booked.length > 8 && <p className="hint small">{booked.length - 8} more: pick them on the check screen.</p>}</div>
      : <p className="hint" style={{ marginTop: 8 }}>No booked invoice to adjust yet.</p>}</div>
  </>;
}

// ------------------------------------------------------------------ Supplier: My invoices
export function MyInvoices({ go }: { go?: (id: string) => void }) {
  const [rows, setRows] = useState<any[]>([]); const [f, setF] = useState('all'); const [sel, setSel] = useState<number | null>(null);
  const [type, setType] = useState('');      // v46a: PO / non-PO filter (Mitesh 27-Nov)
  const load = useCallback(() => api<any[]>('/api/supplier/invoices').then(setRows).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  const saved = useDrafts<{ d: any; file: string | null }>('invoice');      // v46g point 8: "Saved, not sent" tab
  if (sel) return <SupplierBill id={sel} back={() => { setSel(null); load(); }} />;
  const FL: Record<string, [string, (r: any) => boolean]> = { all: ['All', () => true], prog: ['In progress', r => ['DRAFT', 'PENDING_APPROVAL', 'AP_REVIEW', 'POSTING', 'ORACLE_ERROR'].includes(r.status)],
    query: ['Queries to answer', r => r.status === 'QUERY'], done: ['Accepted', r => r.status === 'IN_ORACLE'], rej: ['Rejected / withdrawn', r => ['REJECTED', 'CANCELLED'].includes(r.status)] };
  const list = rows.filter((FL[f] ?? FL.all)[1]).filter(r => !type || (type === 'PO' ? r.kind === 'PO' : r.kind !== 'PO'));
  return <>
    <div className="head"><div><h1>My invoices</h1><p className="sub">Status, queries and Oracle acceptance of the invoices you submitted.</p></div>
      {go && <button className="btn" onClick={() => go('vupload')}>Submit invoice</button>}</div>
    <div className="vf" role="group" aria-label="Filter">{Object.entries(FL).map(([k, [l, fn]]) => <button key={k} aria-pressed={f === k} onClick={() => setF(k)}>{l} ({rows.filter(fn).length})</button>)}
      <button aria-pressed={f === 'saved'} onClick={() => setF('saved')}>Saved, not sent ({saved.list.length})</button></div>
    {f === 'saved' ? <div style={{ marginTop: 12 }}>{saved.list.length ? <DraftList d={saved} what="invoice" onOpen={() => {}}
        openRow={x => { try { sessionStorage.setItem('dkap:openDraft', String(x.id)); } catch { /* ignore */ } location.hash = 'vupload'; }} />
      : <p className="hint">No saved invoice. "Save" on the check page keeps a part-filled invoice here with its file.</p>}</div>
    : <div style={{ marginTop: 12 }}><DataTable id="vinv" title="My invoices" rows={list} sticky={2} onRow={r => setSel(r.id)} empty="No invoices."
      tools={<select aria-label="Type" style={{ width: 'auto' }} value={type} onChange={e => setType(e.target.value)}><option value="">All types</option><option value="PO">PO invoice</option><option value="NONPO">Non-PO</option></select>} cols={[
      { key: 'status', label: 'Status', value: r => r.statusLabel ?? r.status, render: r => <><St s={r.status} label={r.statusLabel} />{r.status === 'QUERY' && <span className="small"> · {r.note}</span>}</> },
      { key: 'invoice_num', label: 'Invoice', value: r => `${r.doc_type === 'Tax Invoice' ? '' : `${r.doc_type} `}${r.invoice_num}` },
      { key: 'portal_ref', label: 'Portal ref', render: r => <span className="mono">{r.portal_ref}</span> },
      { key: 'kind', label: 'Type', value: r => r.kind === 'PO' ? `PO ${r.po_number ?? ''}` : 'Non-PO' },
      { key: 'invoice_date', label: 'Date', date: true }, { key: 'location_code', label: 'Billed to' },
      { key: 'total', label: 'Amount', num: true, total: true }]} /></div>}
  </>;
}

function SupplierBill({ id, back }: { id: number; back: () => void }) {
  const [v, setV] = useState<any>(null); const [editing, setEditing] = useState(false); const [msg, setMsg] = useState<string | null>(null);
  const [st, setSt] = useState('det');
  const load = useCallback(() => api(`/api/supplier/invoices/${id}`).then(setV).catch(e => setMsg(e.message)), [id]);
  useEffect(() => { load(); }, [load]);
  if (!v) return msg ? <div className="msg err">{msg}</div> : null;
  if (editing) return <><div className="prow"><button className="btn sm ghost" onClick={() => setEditing(false)}>← Back to the invoice</button></div>
    <SubmitInvoice edit={v} done={() => { setEditing(false); load(); }} /></>;
  const po = v.kind === 'PO';
  const ST: [string, string][] = [['det', 'Details'], ['doc', 'Invoice PDF'], ['match', '3-way match'], ['chk', 'Checks'], ['hist', 'History']];   // prototype v_inv (PO bill)
  const withdraw = async () => { try { setV(await api(`/api/supplier/invoices/${id}/withdraw`, {})); } catch (e: any) { setMsg(e.message); } };
  return <>
    <div className="prow"><button className="btn sm ghost" onClick={back}>← My invoices</button><span className="hint">My invoices › {v.invoiceNum}</span></div>
    <BillHead v={v} />
    {msg && <div className="msg err">{msg}</div>}
    <div className="review"><div className="stack">
      {v.status === 'QUERY' && <div className="note warn"><b>Query from Dorf Ketal:</b> {v.note}<div style={{ marginTop: 8 }}><button className="btn" onClick={() => setEditing(true)}>Correct and submit again</button></div></div>}
      {v.status === 'REJECTED' && <div className="note warn"><b>Rejected:</b> {v.note}</div>}
      {v.status === 'DRAFT' && <div className="note"><b>Draft:</b> a line has no GRN yet. The portal e-mails you when Dorf Ketal receives the goods; then submit it.
        <div style={{ marginTop: 8 }}><button className="btn" onClick={() => setEditing(true)}>Continue the draft</button></div></div>}
      {po && <div className="steps" role="tablist">{ST.filter(([k]) => k !== 'match' || v.status !== 'DRAFT').map(([k, l]) =>
        <button key={k} role="tab" aria-current={st === k ? 'step' : undefined} onClick={() => setSt(k)}>{l}</button>)}</div>}
      {po && st === 'doc' && (v.docs?.length ? <Viewer src={`/api/invoices/docs/${v.docs[0].id}`} mime={v.docs[0].mime} name={v.docs[0].file_name} /> : <div className="card hint">No file.</div>)}
      {po && st === 'match' && <PoMatchTab id={id} v={v} supplier />}
      {po && st === 'chk' && <div className="card"><CheckTable checks={v.checks ?? []} empty="No checks." /></div>}
      {po && st === 'hist' && <HistoryCard rows={v.history.map((h: any) => ({ ...h, action: HIST[h.action] ?? h.action }))} />}
      {po && st === 'det' && <><PoOracleCard id={id} v={v} supplier /><LinesCard v={v} /><PaymentsCard v={v} /><DocsCard v={v} url={`/api/supplier/invoices/${id}/docs`} onAdded={setV} /></>}
      {!po && <><LateGstCard v={v} onDone={setV} />
      <LinesCard v={v} />
      <PaymentsCard v={v} />
      <DocsCard v={v} url={`/api/supplier/invoices/${id}/docs`} onAdded={setV} />
      {v.docs?.length > 0 && <Viewer src={`/api/invoices/docs/${v.docs[0].id}`} mime={v.docs[0].mime} name={v.docs[0].file_name} />}
      <HistoryCard rows={v.history.map((h: any) => ({ ...h, action: HIST[h.action] ?? h.action }))} /></>}</div>
      <aside className="rrail"><div className="card"><div className="small hint">STATUS</div><div style={{ fontSize: 24, fontWeight: 700 }}>{inr(v.total)}</div>
        <dl className="kv" style={{ marginTop: 8 }}><div><dt>Status</dt><dd><St s={v.status} label={v.status === 'IN_ORACLE' ? 'Accepted by Dorf Ketal' : v.statusLabel} /></dd></div>
          {po ? <div><dt>PO</dt><dd className="mono">{v.poNumber}</dd></div> : <div><dt>Approver</dt><dd>{v.requester ?? '—'}</dd></div>}<div><dt>Portal reference</dt><dd className="mono">{v.ref}</dd></div></dl>
        {['PENDING_APPROVAL', 'QUERY', 'DRAFT'].includes(v.status) && <button className="btn ghost danger wide" onClick={withdraw}>{v.status === 'DRAFT' ? 'Delete the draft' : 'Withdraw invoice'}</button>}</div></aside></div>
  </>;
}

// ------------------------------------------------------------------ shared review parts
/** v46j (3.44 point 4): key to the field source labels, shown above the form for Dorf Ketal users (Indexer, AP). */
export function SrcKey() {
  return <div className="srckey"><b>Key:</b> <span className="srcl ai">AI – Check</span> read by AI – check it against the invoice
    <span className="srcl qr">From E-Invoice QR</span> signed by the GST portal <span className="srcl typed">Typed</span> typed by hand <span className="srcl ok">✓ Checked</span> checked by a person <span className="srcl ok">✓ Verified</span> two sources agree – no tick needed</div>;
}
const r2 = (n: number) => Math.round(n * 100) / 100;   // as the server (invoices.ts), so both give the same paise
/** v47e: the same line arithmetic as the server (computeLines): taxable = qty x rate; CGST / SGST each rounded, as printed. */
function localLines(lines: any[]) {
  return lines.map(l => { const taxable = r2((Number(l.qty) || 0) * (Number(l.rate) || 0)); const pct = l.gstType === 'NONE' ? 0 : Number(l.gstRate) || 0;
    return { taxable, gstAmount: /CGST/.test(String(l.gstType)) ? r2(2 * r2(taxable * pct / 200)) : r2(taxable * pct / 100) }; });
}

/** S5 (v44, internal users only, no %): where a value came from - QR (signed e-invoice), PDF text, AI reading, the supplier's typing, or AI then confirmed. */
export function SrcMark({ v, k }: { v: any; k: string }) {
  if (!v.readingId) return null;
  const s = v.fieldSources?.[k]; const ok = (v.confirmedFields ?? []).includes(k);
  const [cls, label, tip] = s === 'QR' ? ['QR', 'QR', 'From the signed e-invoice QR code'] : s === 'TEXT' ? ['TEXT', 'PDF', 'Read from the text of the PDF']
    : s === 'TEXT+AI' ? ['TEXT', 'PDF+AI', 'The PDF text and the AI reading gave the same value (v47e)']
    : s === 'AI' ? ['AI', ok ? 'AI ✓' : 'AI', ok ? 'Read by AI; the supplier / indexer confirmed it' : 'Read by AI'] : ['TYPED', 'TYPED', 'Typed or changed by hand (not what was read)'];
  return <span className={`src ${cls}`} title={tip}>{label}</span>;
}
function BillHead({ v, internal }: { v: any; internal?: boolean }) {
  const fact = (k: string, val: React.ReactNode, sub?: React.ReactNode, src?: string) => <div><dt>{k}{internal && src && <SrcMark v={v} k={src} />}</dt><dd>{val}</dd>{sub && <div className="hint small">{sub}</div>}</div>;
  return <div className="card" style={{ marginTop: 10 }}>
    {/* v48f (tracker row 8): blocked supplier - red pop-up naming the reason; the action is stopped */}
    {v.blocked && <div className="block-pop" role="alert"><b>Supplier blocked</b> – {v.blocked.reasons.join('; ')}. Approval, AP review and sending to Oracle are stopped until the block is lifted.</div>}
    {v.reviewTeam === 'EXIM' && <div className="note info">Duty drawback claimed by Dorf Ketal (Bill of Export {v.dbk?.billOfExport ?? '—'}, scheme {v.dbk?.scheme ?? '—'}): <b>pay from foreign currency inward</b> – reviewed by the EXIM Team instead of AP.</div>}
    {v.otv && <div className="note info">One-time vendor payment to <b>{v.otv.payeeName}</b>{v.otv.online ? ' (online payment)' : ` · account XXXX${v.otv.last4 ?? ''} · IFSC ${v.otv.ifsc ?? ''}`} · approval in the mail: {v.otv.approval?.email} “{v.otv.approval?.words}”</div>}
    <div className="prow between"><h1 style={{ margin: 0 }}>{v.docType === 'Tax Invoice' ? 'Bill' : v.docType} #{v.invoiceNum} <St s={v.status} label={v.statusLabel} /></h1>
      <Flow s={v.status} po={v.kind === 'PO'} paid={v.kind === 'PO' && v.oracle?.paymentStatus === 'Y'} /></div>
    <dl className="kv kv2" style={{ marginTop: 10 }}>
      {fact('Vendor', v.supplier, <>{v.supplierNumber} · <span className="mono">{v.supGstin ?? 'no GSTIN'}</span></>, 'supplierGstin')}
      {fact('Bill to', `${v.ou ?? ouName(v.orgId)}${v.location ? ` · ${v.location}` : ''}`, <span className="mono">{v.dkGstin}</span>, 'dkGstin')}
      {fact('Invoice no.', <span className="mono">{v.invoiceNum}</span>, undefined, 'invoiceNum')}
      {fact('Invoice date', fmtD(v.invoiceDate), v.reverseCharge ? 'Reverse charge' : undefined, 'invoiceDate')}
      {v.kind === 'PO' ? fact('PO', <span className="mono">{v.poNumber}</span>, `Portal ref ${v.ref}`) : fact('Approver', v.requester ?? '—', `Portal ref ${v.ref}`)}
      {fact('Amount', inr(v.total), v.gst ? 'incl. GST' : 'no GST', 'total')}</dl>
    {internal && v.readingId && <p className="small" style={{ margin: '6px 0 0' }}>Source of each value: <span className="src QR">QR</span> signed e-invoice · <span className="src TEXT">PDF</span> text of the file ·
      <span className="src AI">AI</span> AI reading (✓ confirmed) · <span className="src TYPED">TYPED</span> typed by hand. Only Dorf Ketal users see these.</p>}<BillFacts v={v} /></div>;
}
/** v42: the references on a line, as one short text (DK sales document, import reference, LR, employee, period). */
export function lineRefs(l: any): string {
  const IMP: Record<string, string> = { BL: 'BL', AWB: 'AWB', BOE: 'Bill of Entry', CONSIGNMENT: 'Import consignment', SHIPMENT: 'Import shipment', JOB: 'Job', CONTAINER: 'Container' };
  return [l.salesDocNo && `DK sales doc ${l.salesDocNo}`, l.importRef && `${IMP[l.importRefType] ?? 'Import ref'} ${l.importRef}`, l.consignmentNo && `Consignment ${l.consignmentNo}`, l.containerNo && `Container ${l.containerNo}`, l.lrNo && `LR ${l.lrNo}`,
    l.vehicleNo && `Vehicle ${l.vehicleNo}`, l.ewayBill && `E-way ${l.ewayBill}`, l.employeeCode && `Employee ${l.employeeCode}`, !l.employeeCode && l.travellerName && `Traveller ${l.travellerName}`,
    l.period && `Period ${l.period}`, l.reimbursement && 'Pass-through',
    (l.laneFrom || l.laneTo) && `Lane ${l.laneFrom ?? '?'} → ${l.laneTo ?? '?'}${l.vehicleType ? ` (${l.vehicleType})` : ''}${l.carrier ? ` · ${l.carrier}` : ''}${l.hazardous === true ? ' · HAZ' : l.hazardous === false ? ' · non-HAZ' : ''}${l.trips ? ` · ${l.trips} trip(s)` : ''}`].filter(Boolean).join(' · ');
}
function LinesCard({ v, laneEdit, onSaved }: { v: any; laneEdit?: boolean; onSaved?: () => void }) {
  // v46i (3.42 pt 8): AP fills / corrects the lane of transport lines; the lane rate is checked again on Save
  const [lanes, setLanes] = useState<any[] | null>(null); const [lmsg, setLmsg] = useState('');
  const startLanes = () => setLanes(v.lines.map((l: any) => ({ lineNo: l.lineNo, description: l.description, laneFrom: l.laneFrom ?? '', laneTo: l.laneTo ?? '', vehicleType: l.vehicleType ?? '',
    carrier: l.carrier ?? '', hazardous: l.hazardous ?? null, trips: l.trips != null ? String(l.trips) : '' })));
  const saveLanes = async () => {
    try { await api(`/api/invoices/${v.id}/lanes`, { lines: (lanes ?? []).map(x => ({ ...x, trips: x.trips ? Number(x.trips) : null })) }, 'PUT'); setLanes(null); setLmsg('Lanes saved; the lane rates are checked again (Checks tab).'); onSaved?.(); }
    catch (e: any) { setLmsg(e.message); }
  };
  const setLane = (n: number, k: string, val: any) => setLanes(ls => (ls ?? []).map((x, i) => i === n ? { ...x, [k]: val } : x));
  // S9 (v44): one row per line; its references open in a grey row underneath
  const [open, setOpen] = useState<Set<number>>(() => new Set(v.lines.length <= 3 ? v.lines.filter((l: any) => lineRefs(l)).map((l: any) => l.lineNo) : []));
  const tog = (n: number) => setOpen(s => { const x = new Set(s); if (x.has(n)) x.delete(n); else x.add(n); return x; });
  const po = v.kind === 'PO';
  return <div className="card"><h3>Lines</h3><div className="wrap"><table className="tbl lines"><thead><tr><th className="dt-x" /><th>#</th><th>Description</th><th>HSN / SAC</th>{po && <th>PO line</th>}<th className="num">Qty</th><th className="num">Rate</th><th className="num">Taxable</th><th>GST</th><th className="num">GST amt</th></tr></thead>
    <tbody>{v.lines.map((l: any) => { const r = lineRefs(l); return <Fragment key={l.lineNo}><tr>
      <td className="dt-x">{r && <button className="dt-tog" aria-expanded={open.has(l.lineNo)} title="References" onClick={() => tog(l.lineNo)}>{open.has(l.lineNo) ? '▾' : '▸'}</button>}</td>
      <td>{l.lineNo}</td><td>{l.description}</td><td className="mono">{l.hsnSac}</td>{po && <td>{l.poLineNum ? `${l.poLineNum}${l.poShipmentNum > 1 ? '.' + l.poShipmentNum : ''}` : '—'}</td>}<td className="num nw">{l.qty} {l.uom}</td><td className="num">{inr(l.rate)}</td>
      <td className="num">{inr(l.taxable)}</td><td className="nw">{l.gstType === 'NONE' ? 'None' : `${l.gstType} ${l.gstRate}%`}</td><td className="num">{inr(l.gstAmount)}</td></tr>
      {r && open.has(l.lineNo) && <tr className="dt-sub"><td colSpan={po ? 10 : 9}><span className="small"><b>References:</b> {r}</span></td></tr>}</Fragment>; })}</tbody>
    <tfoot><tr><td colSpan={po ? 7 : 6}>Total{v.roundOff ? ` (round off ${inr(v.roundOff)})` : ''}</td><td className="num">{inr(v.taxable)}</td><td /><td className="num">{inr(v.gst)}</td></tr></tfoot></table></div>
    {laneEdit && !lanes && <div className="prow" style={{ marginTop: 8 }}><button className="btn sm ghost" onClick={startLanes}>Lanes (transport rate card)</button>{lmsg && <span className="small">{lmsg}</span>}</div>}
    {laneEdit && lanes && <div className="card" style={{ marginTop: 8 }}><h3>Lane of each transport line</h3><p className="hint small">From, to, vehicle / container type and the carrier on the LR: compared with the agreement's rate card (the carrier's own rate). Leave empty on lines that are not transport.</p>
      <div className="wrap"><table className="tbl compact"><thead><tr><th>#</th><th>Line</th><th>From</th><th>To</th><th>Vehicle / container</th><th>Carrier</th><th>HAZ</th><th>Trips</th></tr></thead>
        <tbody>{lanes.map((x, n) => <tr key={x.lineNo}><td>{x.lineNo}</td><td className="small">{x.description}</td>
          <td><input value={x.laneFrom} maxLength={80} onChange={e => setLane(n, 'laneFrom', e.target.value)} /></td><td><input value={x.laneTo} maxLength={80} onChange={e => setLane(n, 'laneTo', e.target.value)} /></td>
          <td><input value={x.vehicleType} maxLength={60} onChange={e => setLane(n, 'vehicleType', e.target.value)} /></td><td><input value={x.carrier} maxLength={120} onChange={e => setLane(n, 'carrier', e.target.value)} /></td>
          <td><select value={x.hazardous == null ? '' : x.hazardous ? 'Y' : 'N'} onChange={e => setLane(n, 'hazardous', e.target.value === '' ? null : e.target.value === 'Y')}><option value="">–</option><option value="Y">HAZ</option><option value="N">Non HAZ</option></select></td>
          <td><input inputMode="decimal" style={{ width: 70 }} value={x.trips} onChange={e => setLane(n, 'trips', e.target.value)} /></td></tr>)}</tbody></table></div>
      <div className="prow" style={{ marginTop: 8, gap: 8 }}><button className="btn sm" onClick={saveLanes}>Save lanes</button><button className="btn sm ghost" onClick={() => setLanes(null)}>Cancel</button>{lmsg && <span className="small">{lmsg}</span>}</div></div>}
    {v.description && <p className="hint" style={{ marginTop: 8 }}>{v.description}</p>}
    {(v.poNumber || v.dkInternalRef || v.ewayBill || v.isImport) && <dl className="kv kv2" style={{ marginTop: 8 }}>
      {v.poNumber && <div><dt>PO number</dt><dd className="mono">{v.poNumber}</dd></div>}
      {v.dkInternalRef && <div><dt>Dorf Ketal reference (stamp)</dt><dd className="mono">{v.dkInternalRef}</dd></div>}
      {v.ewayBill && <div><dt>E-way bill</dt><dd className="mono">{v.ewayBill}</dd></div>}
      {v.isImport && <div><dt>Import</dt><dd>{v.supplierCountry ?? ''} · {v.currency}</dd></div>}</dl>}</div>;
}

// ------------------------------------------------------------------ Dorf Ketal: lists
export function BillById({ id, me, back, from }: { id: number; me: Me; back: () => void; from?: string }) {
  return <BillReview id={id} me={me} mode={has(me, 'AP_FINANCE', 'CFO') ? 'finance' : 'approver'} back={back} from={from} />;
}
const KINDS = [{ value: 'PO', label: 'PO invoice' }, { value: 'NONPO', label: 'Non-PO invoice' }, { value: 'RECURRING', label: 'Recurring bill' }, { value: 'LD', label: 'LD debit memo' }, { value: 'ADVANCE', label: 'Advance' }];
export function Bills({ me, scope, kind, title, msme }: { me: Me; scope: 'ap' | 'all' | 'approvals' | 'approved'; kind?: string; title?: [string, string]; msme?: boolean }) {
  const [rows, setRows] = useState<any[]>([]); const [sel, setSel] = useState<number | null>(null);
  const [done, setDone] = useState<number[]>([]);   // v47i: bills decided in this visit (not offered as next)
  // first card (server): status, dates, invoice or vendor; second card (on the loaded list): as in the prototype Bills page
  const fy = (() => { const t = new Date(); const y = t.getMonth() < 3 ? t.getFullYear() - 1 : t.getFullYear(); return `${y}-04-01`; })();
  // v47i (3.78 point 7): the home card opens all bills filtered on one status
  const [F, setF] = useState(() => { let st = ''; if (scope === 'all' && !kind) { try { st = sessionStorage.getItem('dkap.bills.status') ?? ''; sessionStorage.removeItem('dkap.bills.status'); } catch { /* none */ } }
    return { status: st, q: '', from: scope === 'all' && !kind && !st ? fy : '', to: '', kind: kind ?? '', msme: msme ? 'due' : '' }; });
  const [qText, setQText] = useState('');
  const [G, setG] = useState({ ref: '', location: '', org: '', vendor: '', type: '', expense: '', matching: '', approver: '', due: '' });
  const load = useCallback(() => api<any[]>(`/api/invoices?scope=${scope}&status=${F.status}&q=${encodeURIComponent(F.q)}&from=${F.from}&to=${F.to}&kind=${F.kind}&msme=${F.msme}`).then(setRows).catch(() => {}), [scope, F]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);
  useEffect(() => { setSel(null); }, [scope]);
  // v47h (3.75 point 1): the list stays behind the bill (hidden), so Back finds the same filters, page and scroll
  const T = { ap: ['AP review queue', 'PO invoices come straight here; non-PO invoices arrive after their approvers. Sorted MSME first, then by due date. Non-PO bills go to Oracle through the Payables and India Localization interfaces; PO bills are released and keyed on Oracle\'s ERS invoice.'],
    all: ['Bills', 'Every supplier invoice from the portal, with matching and approval status. Click a bill to open its details, checks and Oracle status.'],
    approvals: ['My approvals', 'Non-PO invoices where the supplier named you as the Dorf Ketal person who used the service.'],
    approved: ['Approved by me', 'Invoices you approved.'] }[scope];
  const H = title ?? T;
  const uniq = (f: (r: any) => any) => [...new Set(rows.map(f).filter(Boolean))].sort() as string[];
  const today = todayIst(); const week = todayIst(7);   // v48a point 5: India calendar
  const typeOf = (r: any) => r.kind && r.kind !== 'NONPO' ? (KINDS.find(k => k.value === r.kind)?.label ?? r.kind) : r.doc_type;
  const list = rows.filter(r => (!G.ref || `${r.portal_ref} ${r.invoice_num}`.toLowerCase().includes(G.ref.toLowerCase()))
    && (!G.location || r.dashboard_location === G.location) && (!G.org || String(r.org_id) === G.org)
    && (!G.vendor || `${r.supplier} ${r.supplier_number}`.toLowerCase().includes(G.vendor.toLowerCase()))
    && (!G.type || typeOf(r) === G.type) && (!G.expense || r.expense_type === G.expense) && (!G.matching || r.matching === G.matching)
    && (!G.approver || (r.approvers ?? []).includes(G.approver) || r.current_approver === G.approver)
    && (!G.due || (G.due === 'overdue' ? r.due_date && r.due_date.slice(0, 10) < today && r.payment_status_flag !== 'Y'
      : G.due === 'week' ? r.due_date && r.due_date.slice(0, 10) >= today && r.due_date.slice(0, 10) <= week && r.payment_status_flag !== 'Y'
      : G.due === 'msme' ? r.msme && r.payment_status_flag !== 'Y' : true)));
  const opt = (xs: string[]) => xs.map(x => ({ value: x, label: x }));
  const MATCH: Record<string, [string, string]> = { MATCHED: ['ok', 'MATCHED'], EXCEPTION: ['bad', 'EXCEPTION'], NO_PO: ['', 'NO PO'], PO: ['info', 'PO'], REVIEW_REQUIRED: ['warn', 'REVIEW_REQUIRED'] };
  // v44 common table: the first two columns stay in place when scrolling sideways (Status, Invoice no.)
  const billCols: Col<any>[] = [
    { key: 'status', label: 'Bill status', value: r => r.statusLabel ?? r.status, render: r => <St s={r.status} label={r.statusLabel} />, nowrap: true },
    { key: 'invoice_num', label: 'Invoice no.', value: r => `${r.invoice_num} ${r.portal_ref ?? ''}`, render: r => <><span className="mono link">{r.invoice_num}</span>
      {r.kind && r.kind !== 'NONPO' ? <div className="small">{typeOf(r)}</div> : r.doc_type !== 'Tax Invoice' ? <div className="small">{r.doc_type}</div> : null}<div className="small mono">{r.portal_ref}</div></> },
    { key: 'supplier', label: 'Vendor', value: r => `${r.supplier} ${r.supplier_number ?? ''}`, render: r => r.supplier, width: 180 },
    // v47i (3.78 / 3.79 point 6): who the bill waits for, and since when
    { key: 'pending', label: 'Pending with', value: r => r.pendingWith ? `${r.pendingWith.who} ${r.pendingWith.role}` : '', render: r => r.pendingWith
      ? <><b className="small">{r.pendingWith.who}</b><div className="small hint">{r.pendingWith.role}{r.pendingWith.since ? ` · ${sinceText(r.pendingWith.since)}` : ''}</div></> : <span className="hint">—</span>, width: 170 },
    { key: 'supplier_number', label: 'Vendor no.', hidden: true },
    { key: 'dashboard_location', label: 'Location', value: r => r.dashboard_location ?? r.location_code ?? '' },
    { key: 'ou_name', label: 'OU', value: r => r.ou_name ?? String(r.org_id ?? ''), hidden: true },
    { key: 'type', label: 'Type', value: typeOf, hidden: true },
    { key: 'expense_type', label: 'Expense type', hidden: true },
    { key: 'ref', label: 'Reference', value: r => r.po_number ?? r.agreement_no ?? 'N/A', render: r => <span className="mono small">{r.po_number ?? r.agreement_no ?? 'N/A'}</span> },
    { key: 'invoice_date', label: 'Invoice date', date: true },
    { key: 'due_date', label: 'Due date', date: true, render: r => <>{r.due_date ? fmtD(r.due_date) : '—'}{r.msme_due && <div><MsmeDue d={r.msme_due} /></div>}</> },
    { key: 'total', label: 'Amount', num: true, total: true },
    { key: 'currency', label: 'Currency', value: r => r.currency ?? 'INR' },
    { key: 'matching', label: 'Matching status', value: r => MATCH[r.matching]?.[1] ?? r.matching, render: r => <><Pill k={MATCH[r.matching]?.[0]}>{MATCH[r.matching]?.[1]}</Pill>
      <div className="small mono">{r.agreement_no ?? (r.matching === 'NO_PO' ? 'No PO linked' : '')}</div>{r.poIssues > 0 ? <div className="small">{r.poIssues} issue(s)</div> : r.warnings > 0 && <div className="small">{r.warnings} warning(s)</div>}</> },
    { key: 'approval', label: 'Approval status', value: r => `${r.approval ?? ''} ${r.current_approver ?? ''} ${(r.approvers ?? []).join(' ')}`, render: r => r.kind === 'PO' ? <span className="small">PO: no approval</span> : <>{r.approval ? <b className="small">{r.approval}</b> : '—'}
      {r.current_approver && r.status === 'PENDING_APPROVAL' && <div className="small">{r.current_approver}</div>}{r.approval === 'IN_PROGRESS' && <div><Pill k="ok">Routed</Pill></div>}</> },
  ];
  return <>
    {sel && <BillReview key={sel} id={sel} me={me} mode={scope === 'approvals' || scope === 'approved' ? 'approver' : 'finance'} from={H[0]} back={() => { setSel(null); load(); }}
      {...(scope === 'approvals' ? { onDecided: (x: number) => setDone(d => [...d, x]), openNext: (x: number) => { setSel(x); window.scrollTo(0, 0); },
        nextUp: (cur: number) => { const left = list.filter(r => r.id !== cur && !done.includes(r.id)); return left.length ? { id: left[0].id, left: left.length, label: `${left[0].supplier ?? ''} · ${left[0].invoice_num} · ${inr(Number(left[0].invoice_total ?? left[0].total ?? 0))}` } : null; } } : {})} />}
    <div hidden={!!sel}>
    {H[0] && <div className="head"><div><h1>{H[0]}</h1><p className="sub">{H[1]}</p></div></div>}
    {scope === 'all' && <>
      <SearchPanel id="bills" quick={{ label: 'Invoice or vendor', value: qText, onChange: setQText }} onSearch={() => qText !== F.q && setF({ ...F, q: qText })}
        tags={([['status', 'Status'], ['from', 'From'], ['to', 'To'], ['q', 'Search']] as [string, string][]).filter(([k]) => (F as any)[k]).map(([k, l]) => ({ label: `${l}: ${(F as any)[k]}`, clear: () => { if (k === 'q') setQText(''); setF({ ...F, [k]: '' }); } }))}>
        <div className="fld"><label>Bill status</label><Select placeholder="All status" value={F.status} onChange={v => setF({ ...F, status: v })}
          options={['PENDING_APPROVAL', 'ROUTING_FIX', 'QUERY', 'SUPPLIER_CONFIRM', 'AP_REVIEW', 'POSTING', 'ORACLE_ERROR', 'IN_ORACLE', 'REJECTED', 'CANCELLED'].map(s => ({ value: s, label: s.replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase()) }))} /></div>
        <div className="fld"><label>Start date</label><input type="date" value={F.from} onChange={e => setF({ ...F, from: e.target.value })} /></div>
        <div className="fld"><label>End date</label><input type="date" value={F.to} onChange={e => setF({ ...F, to: e.target.value })} /></div>
        <div className="fld wide"><label>Invoice or vendor</label><input placeholder="Type and press Enter" value={qText} onChange={e => setQText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') setF({ ...F, q: qText }); }} onBlur={() => qText !== F.q && setF({ ...F, q: qText })} /></div></SearchPanel>
</>}
    <DataTable id={`bills.${scope}${msme ? '.msme' : ''}`} title={H[0] || 'Bills'} rows={list} cols={billCols} sticky={2} onRow={r => setSel(r.id)}
      empty={scope === 'approvals' ? 'Nothing waiting for you.' : 'No bills.'}
      tools={<>{!kind && (scope === 'all' || scope === 'ap') && <select aria-label="Type" style={{ width: 'auto' }} value={F.kind} onChange={e => setF({ ...F, kind: e.target.value })}>
          <option value="">All types</option><option value="PO">PO invoice</option><option value="NONPO">Non-PO</option></select>}
        {!kind && (scope === 'all' || scope === 'ap') && <select aria-label="Matching" style={{ width: 'auto' }} value={G.matching} onChange={e => setG({ ...G, matching: e.target.value })}>
          <option value="">Any matching</option><option value="REVIEW_REQUIRED">Review required</option><option value="MATCHED">Matched</option><option value="NO_PO">No PO</option></select>}
        {scope === 'all' && <select aria-label="Due" style={{ width: 'auto' }} value={G.due} onChange={e => setG({ ...G, due: e.target.value })}>
        <option value="">Any due date</option><option value="overdue">Overdue</option><option value="week">Due in 7 days</option><option value="msme">MSME not yet paid (45 days)</option></select>}</>} />
    </div>
  </>;
}

// ------------------------------------------------------------------ Dorf Ketal: review page
const TABS: [string, string][] = [['det', 'Details'], ['doc', 'Invoice PDF'], ['chk', 'Checks'], ['acct', 'Accounting & tax'], ['hist', 'History']];
// v46a PO invoice (prototype): Details · Invoice PDF · 3-way match · Checks · Accounting & tax · History
const TABS_PO: [string, string][] = [['det', 'Details'], ['doc', 'Invoice PDF'], ['match', '3-way match'], ['chk', 'Checks'], ['acct', 'Accounting & tax'], ['hist', 'History']];
const SEGS = ['gl_company', 'gl_account', 'gl_product', 'gl_client', 'gl_cost_centre', 'gl_location', 'gl_intercompany', 'gl_future1', 'gl_future2'];
const SEGN = ['Company', 'Account', 'Product', 'Client', 'Cost centre', 'Location', 'Intercompany', 'Future 1', 'Future 2'];

/** v47i: "2 h ago", "3 days" - how long a bill has waited. */
export function sinceText(iso: string) {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} day${Math.round(m / 1440) === 1 ? '' : 's'}`;
}

function BillReview({ id, me, mode, back, from, nextUp, openNext, onDecided }: { id: number; me: Me; mode: 'finance' | 'approver'; back: () => void; from?: string;
  nextUp?: (curId: number) => { id: number; left: number; label: string } | null; openNext?: (id: number) => void; onDecided?: (id: number) => void }) {
  // v47i (3.78 / 3.79 point 4): after an approver's decision, "Next for approval" - opened with a click, never by itself
  const [decided, setDecided] = useState(false);
  const [tdsConfirm, setTdsConfirm] = useState('');
  const [customsConfirm, setCustomsConfirm] = useState('');   // v48b (4.12): AP's reason to send a bill with a customs Stop (B / D)   // v47i (3.79 point 9): AP's reason when the site's TDS section does not fit the service
  const [v, setV] = useState<any>(null);
  // v47i (3.78 point 8): a status that changed on Refresh is highlighted for a moment
  const prevStatus = useRef<string | null>(null); const [flash, setFlash] = useState(false);
  useEffect(() => { const st = v?.status ?? null; if (prevStatus.current && st && st !== prevStatus.current) { setFlash(true); const t = setTimeout(() => setFlash(false), 2500); prevStatus.current = st; return () => clearTimeout(t); } prevStatus.current = st; }, [v?.status]); const [t, setT] = useState('det'); const [note, setNote] = useState('');
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const [coding, setCoding] = useState<any>(null); const [pick, setPick] = useState(''); const [glErr, setGlErr] = useState('');
  // v46d (Mitesh 30-Nov point 10): "Show invoice beside" – tabs on the left, decision panel and the invoice copy on the right; the choice is remembered
  const [beside, setBeside] = useState(() => { try { return localStorage.getItem('dk.invoiceBeside') === '1'; } catch { return false; } });
  const flipBeside = (x: boolean) => { setBeside(x); try { localStorage.setItem('dk.invoiceBeside', x ? '1' : '0'); } catch { /* private window */ } };
  const load = useCallback(() => api(`/api/invoices/${id}`).then(x => { setV(x); setCoding({ vendorSiteId: x.vendorSiteId ?? (x.kind === 'ADVANCE' ? null : x.oracleSites?.[0]?.vendorSiteId ?? null),   // advance: AP picks the site, i.e. the TDS
    glDate: x.glDate?.slice(0, 10) ?? '',
    lines: x.lines.map((l: any) => {
      const prop = (x.lineProposals ?? []).find((p: any) => p.lineNo === l.lineNo);
      const saved = (x.savedParts ?? []).filter((p: any) => p.lineNo === l.lineNo);
      const parts = saved.length ? saved : !l.glAccount && prop?.parts?.length > 1 ? prop.parts : [];
      return { lineNo: l.lineNo, seg: (l.glAccount ?? prop?.parts?.[0]?.account ?? x.glProposal.join('.')).split('.').map((g: string, k: number) => k === 0 && x.glProposal?.[0] ? x.glProposal[0] : g), blocked: !!l.blocked, taxRates: l.taxRates ?? [],
        parts: parts.map((p: any) => ({ amount: String(p.amount), account: p.account, basis: p.basis ?? '' })) };
    }) }); })
    .catch(e => setMsg({ t: 'err', s: e.message })), [id]);
  useEffect(() => { load(); }, [load]);
  if (!v || !coding) return msg ? <div className="msg err">{msg.s}</div> : null;
  const cs: Check[] = v.checks ?? [];
  const ldCheck = mode === 'finance' && v.kind === 'LD' && v.status === 'PENDING_APPROVAL' && has(me, 'AP_FINANCE') && v.createdById !== me.id;
  const canApprove = ldCheck || (mode === 'approver' && !!v.canAct);
  const ap = mode === 'finance' && has(me, 'AP_FINANCE');
  // AP finalises the accounting at any stage after submission, in parallel with the approvals (Mitesh 24-Nov 11:21)
  const isPo = v.kind === 'PO';
  const canCode = ap && !isPo && !['POSTING', 'IN_ORACLE', 'REJECTED', 'CANCELLED'].includes(v.status);
  const poDecide = ap && isPo && v.status === 'AP_REVIEW';
  const act = async (path: string, body: object = {}, ok = '') => {
    setBusy(true); setMsg(null);
    try { const r = await api(`/api/invoices/${id}/${path}`, body); setV(r); setNote(''); setMsg({ t: 'ok', s: ok || `Done: ${r.statusLabel}` });
      if (mode === 'approver' && ['approve', 'query', 'reject'].includes(path)) { setDecided(true); onDecided?.(id); }
      await load(); }
    catch (e: any) { setMsg({ t: 'err', s: e.message }); } finally { setBusy(false); }
  };
  const saveCoding = async () => {
    setBusy(true); setMsg(null);
    try { await api(`/api/invoices/${id}/coding`, { vendorSiteId: coding.vendorSiteId, glDate: coding.glDate || null,
      lines: coding.lines.map((l: any) => ({ lineNo: l.lineNo, glAccount: l.seg.every((s: string) => s) ? l.seg.join('.') : null, blocked: l.blocked, taxRates: l.taxRates,
        parts: l.parts.length > 1 ? l.parts.map((p: any) => ({ amount: Number(p.amount) || 0, account: String(p.account).trim(), basis: p.basis || null })) : [] })) }, 'PUT');
      await load(); setMsg({ t: 'ok', s: 'Accounting saved' }); return true; }
    catch (e: any) { setMsg({ t: 'err', s: e.message }); return false; } finally { setBusy(false); }
  };
  const setLine = (n: number, patch: object) => setCoding((c: any) => ({ ...c, lines: c.lines.map((l: any, i: number) => i === n ? { ...l, ...patch } : l) }));

  // v48d (4.21 point 2, Mitesh 14-Dec): the approver sees the checks that failed or warned (e.g. no agreement) at the top of Details
  const flagged = cs.filter(c => c.result !== 'PASS');
  const APPROVER_CHECKS = mode === 'approver' && flagged.length > 0 ? <div className="card" role="region" aria-label="Checks to note">
    <div className="sec-title"><h3>Checks to note before you decide</h3><Pill k={pillKind(worst(cs))}>{flagged.filter(c => c.result === 'FAIL').length} failed · {flagged.filter(c => c.result === 'WARN').length} warning(s)</Pill></div>
    <table className="tbl compact" style={{ marginTop: 6 }}><thead><tr><th>Result</th><th>Check</th><th>What it means</th><th>Who acts</th></tr></thead>
      <tbody>{flagged.map((c, i) => <tr key={i}><td><Pill k={pillKind(c.result)}>{c.result === 'FAIL' ? 'Failed' : c.result === 'WARN' ? 'Warning' : c.result}</Pill></td>
        <td>{c.area} – {c.check}</td><td>{c.message}</td><td>{c.owner === 'Finance' ? 'AP / Finance' : c.owner}</td></tr>)}</tbody></table>
    <p className="small hint" style={{ marginTop: 6 }}>For information: AP handles these before the bill goes to Oracle. All checks are on the <button type="button" className="btn xs ghost" onClick={() => setT('chk')}>Checks</button> tab.</p></div> : null;

  let body: React.ReactNode = null;
  if (t === 'det' && isPo) body = <>{APPROVER_CHECKS}<PoOracleCard id={id} v={v} /><LinesCard v={v} /><PaymentsCard v={v} />{mode === 'finance' && <V47BillCards id={id} v={v} me={me} onChanged={load} />}<QueriesCard v={v} me={me} onDone={() => load()} />
    {v.irn && <div className="card"><h3>E-invoice</h3><p className="mono small">{v.irn}</p></div>}</>;
  else if (t === 'match') body = <PoMatchTab id={id} v={v} me={me} onChanged={load} />;
  else if (t === 'acct' && isPo) body = <PoAccounting v={v} />;
  else if (t === 'det') body = <>{APPROVER_CHECKS}<ChainCard v={v} me={me} canReassign={mode === 'finance' && has(me, 'AP_FINANCE') && v.status === 'PENDING_APPROVAL' && v.kind !== 'LD'} onDone={load} /><LinesCard v={v} laneEdit={mode === 'finance' && has(me, 'AP_FINANCE') && !!v.agreementId && !['IN_ORACLE', 'PAID', 'PART_PAID', 'REJECTED', 'CANCELLED'].includes(v.status)} onSaved={load} />
    <PaymentsCard v={v} />{mode === 'finance' && <V47BillCards id={id} v={v} me={me} onChanged={load} />}{mode === 'finance' && <CustomsCard v={v} confirm={v.status === 'AP_REVIEW' ? { value: customsConfirm, set: setCustomsConfirm } : undefined} />}<QueriesCard v={v} me={me} onDone={() => load()} />{mode === 'finance' && <LdOnBill v={v} me={me} onDone={() => load()} />}
    {v.irn && <div className="card"><h3>E-invoice</h3><p className="mono small">{v.irn}</p><p className="hint">QR signature check follows with the IRP service (Decision Log 2.83); the GSTR-2B result is in the GSTR-2B card above.</p></div>}</>;
  else if (t === 'doc') body = <><DocsCard v={v} url={`/api/invoices/${id}/docs`} onAdded={() => load()} required={v.requiredDocs} />
    {v.docs?.length ? <Viewer src={`/api/invoices/docs/${v.docs[0].id}`} mime={v.docs[0].mime} name={v.docs[0].file_name} /> : <div className="card empty">No invoice copy (raised by Dorf Ketal).</div>}</>;
  else if (t === 'chk') body = <div className="card"><div className="sec-title"><h3>Checks at submission</h3><Pill k={pillKind(worst(cs))}>{cs.filter(c => c.result === 'WARN').length} warning(s)</Pill></div><CheckTable checks={cs} /></div>;
  else if (t === 'hist') body = <HistoryCard rows={v.history.map((h: any) => ({ ...h, action: (HIST[h.action] ?? h.action) + (h.note ? `: ${h.note}` : '') }))} />;
  else if (t === 'acct') body = <>
    {(v.lcm ?? []).length > 0 && <LcmCard rows={v.lcm} />}
    <div className="card"><div className="sec-title"><h3>Oracle coding</h3>{canCode && v.kind === 'NONPO' && <button className="btn sm ghost" disabled={busy}
      onClick={() => { setBusy(true); setMsg(null); api(`/api/invoices/${id}/repropose`, {}).then(() => load()).then(() => setMsg({ t: 'ok', s: 'Accounting proposed again from the approval matrix' })).catch(e => setMsg({ t: 'err', s: e.message })).finally(() => setBusy(false)); }}>Propose again from the matrix</button>}</div>
      <p className="hint">Non-PO invoice. Oracle site carries the TDS section (applied at validation from the site default, D15 1A). GL account: company from the OU; {v.matrix ? <>the rest from the approval matrix row <b>{v.matrix.expenseType}</b> (account {v.matrix.account}{v.matrix.byProduct ? '; product by product sold: set it' : ''})</> : 'no matrix row: location from the Dorf Ketal GSTIN, the rest from the approver\'s employee master; pick the natural account'}.</p>
      <div className="form" style={{ marginTop: 10 }}>
        <Field label="Oracle supplier site" req hint={v.kind === 'ADVANCE' ? 'Advance: pick the site whose TDS section applies (AP Finance decides the TDS, 13-Nov)' : undefined}><Select value={coding.vendorSiteId ? String(coding.vendorSiteId) : ''} disabled={!canCode} onChange={x => setCoding({ ...coding, vendorSiteId: x ? Number(x) : null })}
          options={v.oracleSites.map((s: any) => ({ value: String(s.vendorSiteId), label: `${s.siteCode} · ${s.tds}` }))} /></Field>
        <Field label="GL date" hint={glErr ? undefined : 'Blank = the day it is sent. Must be in an open AP and GL period.'} err={glErr || undefined}><input type="date" value={coding.glDate} disabled={!canCode}
          onChange={e => { const g = e.target.value; setCoding({ ...coding, glDate: g }); setGlErr('');
            if (g) api<any>(`/api/oracle/period-check?date=${g}`).then(r => { if (!r.ok) { setGlErr(r.issues.join('; ')); setCoding((c: any) => ({ ...c, glDate: '' })); } }).catch(() => {}); }} /></Field>
        <Field label="Oracle organisation / location"><input readOnly className="ro" value={`${v.invOrg} / ${v.oracleLocation} · ${v.location}`} /></Field>
        <Field label="GST route"><input readOnly className="ro" value={v.reverseCharge ? 'Reverse charge: self-assessed GST (Dorf Ketal pays)' : v.sez && v.lines.every((l: any) => l.gstType === 'NONE' || Number(l.gstRate) === 0) ? 'SEZ unit: IGST at 0% (LUT) – sent to Oracle as IGST 0%'
          : v.lines.every((l: any) => l.gstType === 'NONE') ? 'No GST on this document'
          : `${v.interState ? 'Inter-state / SEZ: IGST' : 'Intra-state: CGST + SGST'}${v.lines.every((l: any) => Number(l.gstRate) === 0) ? ' at 0%' : ''}`} /></Field>
      </div></div>
    <TdsCard v={v} vendorSiteId={coding.vendorSiteId} siteTds={v.oracleSites.find((s: any) => s.vendorSiteId === coding.vendorSiteId)?.tds} confirm={v.status === 'AP_REVIEW' ? { value: tdsConfirm, set: setTdsConfirm } : undefined} />
    {coding.lines.map((l: any, n: number) => { const line = v.lines[n]; return <div className="card" key={l.lineNo}>
      <div className="sec-title"><h3>Line {l.lineNo}: {line.description}</h3><span>{inr(line.taxable)} · {line.gstType === 'NONE' ? 'no GST' : `${line.gstType} ${line.gstRate}% = ${inr(line.gstAmount)}`}</span></div>
      {lineRefs(line) && <p className="hint small">{lineRefs(line)}</p>}
      {line.acctStatus && <p className="small" style={{ margin: '4px 0' }}>{({ FINAL: <Pill k="ok">Finalised by AP</Pill>, PROPOSED: <Pill k="warn">Proposed by the portal – check and save to finalise</Pill>, PENDING: <Pill k="bad">Accounting pending</Pill> } as any)[line.acctStatus]}
        {line.acctNote && line.acctStatus !== 'FINAL' && <span className="hint"> {line.acctNote}</span>}</p>}
      <AccountBasis prop={(v.lineProposals ?? []).find((p: any) => p.lineNo === l.lineNo)} />
      {l.parts.length > 1 ? <SplitEditor parts={l.parts} total={line.taxable} can={canCode} onChange={parts => setLine(n, { parts, seg: String(parts[0]?.account ?? '').split('.') })} />
      : <div className="form" style={{ gridTemplateColumns: 'repeat(3, minmax(0,1fr))' }}>{SEGS.map((s, k) => <Field key={s} label={SEGN[k]} req={k === 1}>
        <SegPick set={s} value={l.seg[k]} disabled={!canCode || k === 0 || (k === 1 && v.kind === 'NONPO' && !(v.matrixAccounts ?? []).length)} only={k === 1 && v.kind === 'NONPO' ? v.matrixAccounts ?? [] : undefined} onPick={x => setLine(n, { seg: l.seg.map((y: string, j: number) => j === k ? (x ?? '') : y) })} /></Field>)}</div>}
      {canCode && <div className="prow" style={{ gap: 8, marginTop: 8 }}>
        {(() => { const prop = (v.lineProposals ?? []).find((p: any) => p.lineNo === l.lineNo); return prop?.parts?.length ? <button className="btn sm ghost" onClick={() => setLine(n, prop.parts.length > 1
          ? { parts: prop.parts.map((p: any) => ({ amount: String(p.amount), account: p.account, basis: p.basis })), seg: prop.parts[0].account.split('.') }
          : { parts: [], seg: prop.parts[0].account.split('.') })}>Use the proposed account{prop.parts.length > 1 ? 's' : ''}</button> : null; })()}
        {l.parts.length > 1 ? <button className="btn sm ghost" onClick={() => setLine(n, { parts: [] })}>One account for the line</button>
          : <button className="btn sm ghost" onClick={() => setLine(n, { parts: [{ amount: String(line.taxable), account: l.seg.join('.'), basis: '' }, { amount: '0', account: l.seg.join('.'), basis: '' }] })}>Split the line</button>}</div>}
      <div className="prow" style={{ marginTop: 8 }}><label className="chk"><input type="checkbox" checked={l.blocked} disabled={!canCode} onChange={e => setLine(n, { blocked: e.target.checked })} /> Sec 17(5) blocked credit: no ITC, GST to the expense account (Tax to confirm)</label></div>
      <TaxRates v={v} line={line} sel={l.taxRates} can={canCode} onChange={x => setLine(n, { taxRates: x })} />
    </div>; })}
    {v.oracleLog?.length > 0 && <div className="card"><h3>Oracle integration log</h3><div className="log" style={{ marginTop: 10 }}>
      {v.oracleLog.map((x: any, i: number) => <div key={i}>{new Date(x.at).toLocaleString('en-IN')} · {x.step} · {x.status} · {x.message}{x.requestId && showIds() ? ` (request ${x.requestId})` : ''}</div>)}</div></div>}</>;
  const crumb = from ?? (mode === 'approver' ? 'My approvals' : 'Bills');   // v47h (3.75 point 1): the page the bill was opened from
  const hasDoc = !!v.docs?.length;
  const besideOn = beside && hasDoc && t !== 'doc';
  const TABS_BAR = <>
    <div className="steps" role="tablist" style={{ marginTop: 12 }}>{(isPo ? TABS_PO : TABS).filter(([k]) => k !== 'acct' || mode === 'finance').map(([k, l]) => <button key={k} role="tab" aria-current={t === k ? 'step' : undefined} onClick={() => setT(k)}>
      {l}{k === 'chk' && cs.some(c => c.result !== 'PASS') ? ` (${cs.filter(c => c.result !== 'PASS').length})` : ''}</button>)}</div>
  </>;
  const DECISION = <><aside className="rrail"><div className="card"><div className="small hint">DECISION</div><div style={{ fontSize: 24, fontWeight: 700 }}>{inr(v.total)}</div>
        <dl className="kv" style={{ marginTop: 8 }}><div><dt>Status</dt><dd className={flash ? 'flash-ok' : ''}><St s={v.status} label={v.statusLabel} /></dd></div>
          {v.pendingWith && <div><dt>Pending with</dt><dd><b>{v.pendingWith.who}</b><div className="small">{v.pendingWith.role}{v.pendingWith.since ? ` · since ${sinceText(v.pendingWith.since)}` : ''}</div></dd></div>}
          {v.oracleInvoiceId && <div><dt>Voucher number</dt><dd className="mono" title={showIds() ? `Oracle invoice id ${v.oracleInvoiceId}` : undefined}>{v.voucher ?? 'read from Oracle tonight'}</dd></div>}
          {v.oracleInvoiceId && <div><dt>GL date</dt><dd>{v.oracleGlDate ? fmtD(v.oracleGlDate) : '—'}</dd></div>}
          {v.oracleStatus && <div><dt>Validation</dt><dd>{v.oracleStatus}</dd></div>}
          {v.oracleHolds?.length > 0 && <div><dt>Holds</dt><dd>{v.oracleHolds.map((h: any) => h.hold).join(', ')}</dd></div>}</dl>
        {decided && mode === 'approver' && nextUp && (() => { const n = nextUp(id);
          return <div className="nextbar">{n ? <button className="btn wide" onClick={() => openNext?.(n.id)}>Next for approval ({n.left} left) →<div className="small" style={{ fontWeight: 400 }}>{n.label}</div></button>
            : <div className="small">Nothing else is waiting for your approval.</div>}
            <button className="btn ghost wide" onClick={back}>Back to the list</button></div>; })()}
        {canApprove && <>
          {v.matrixOptions?.length > 0 && !v.matrix && <Field label="Type of expense (approval matrix)" req hint="Several rows match this supplier; pick the one this invoice is for. It sets the next approvers and the GL coding.">
            <Select value={pick} onChange={setPick} options={v.matrixOptions.map((o: any) => ({ value: String(o.id), label: o.label }))} /></Field>}
          <Field label={v.createdById ? 'Note (needed for a rejection)' : 'Note to the supplier (needed for a query or rejection)'}><textarea rows={3} value={note} onChange={e => setNote(e.target.value)} /></Field>
          <button className="btn wide" disabled={busy} onClick={() => act('approve', { note: note || undefined, matrixId: pick ? Number(pick) : undefined }, 'Approved')}>✓ Approve</button>
          {!v.createdById && <button className="btn ghost wide" disabled={busy} onClick={() => note.trim() ? act('query', { note }) : setMsg({ t: 'err', s: 'Write the query first' })}>Query to supplier</button>}
          <button className="btn danger ghost wide" disabled={busy} onClick={() => note.trim() ? act('reject', { note }) : setMsg({ t: 'err', s: 'Write the reason first' })}>Reject</button>
          {v.kind === 'NONPO' && !v.createdById && <NotMine v={v} onDone={m => { setMsg({ t: 'ok', s: m }); if (mode === 'approver') { setDecided(true); onDecided?.(id); } load(); }} />}</>}
        {isPo && <PoDecision v={v} can={poDecide} busy={busy} note={note} setNote={setNote} act={act} />}
        {ap && v.status === 'ROUTING_FIX' && <RoutingFix v={v} onDone={(r, m) => { if (r) setV(r); setMsg({ t: 'ok', s: m }); load(); }} onErr={e => setMsg({ t: 'err', s: e })} />}
        {canCode && <>
          {v.status === 'AP_REVIEW' && <button className="btn wide" disabled={busy || v.chain?.some((c: any) => c.status === 'APPROVED' && c.userId === me.id)} onClick={async () => { if (await saveCoding()) act('send', { tdsConfirm: tdsConfirm || undefined, customsConfirm: customsConfirm || undefined }, v.kind === 'ADVANCE' ? 'Sent to Oracle: the import and validation run now; this page shows the result.' : 'Queued for Oracle: it goes with the next batch of this OU (one import and one validation every 15 minutes).'); }}>Send to Oracle</button>}
          {/* v46e point 18: urgent bills skip the batch */}
          {v.status === 'AP_REVIEW' && v.kind !== 'ADVANCE' && <button className="btn ghost wide" disabled={busy || v.chain?.some((c: any) => c.status === 'APPROVED' && c.userId === me.id)} title="Urgent: import and validate this bill on its own now, without waiting for the batch" onClick={async () => { if (await saveCoding()) act('send', { now: true, tdsConfirm: tdsConfirm || undefined, customsConfirm: customsConfirm || undefined }, 'Sent to Oracle now: the import and validation run now; this page shows the result.'); }}>Send now (urgent)</button>}
          {v.status === 'ORACLE_ERROR' && <button className="btn wide" disabled={busy} onClick={async () => { if (await saveCoding()) act('retry', {}, 'Retry started'); }}>Save and retry</button>}
          <button className="btn ghost wide" disabled={busy} onClick={saveCoding}>Save accounting</button>
          {v.chain?.some((c: any) => c.status === 'APPROVED' && c.userId === me.id) && <p className="small" style={{ color: 'var(--fail)' }}>You approved this invoice: another AP Finance user sends it to Oracle.</p>}
          <Field label="Note to the supplier"><textarea rows={2} value={note} onChange={e => setNote(e.target.value)} /></Field>
          <button className="btn ghost wide" disabled={busy || !note.trim()} onClick={() => act('query', { note })}>Query to supplier</button>
          <button className="btn danger ghost wide" disabled={busy || !note.trim()} onClick={() => act('reject', { note })}>Reject</button></>}
        {v.status === 'POSTING' && v.oracleBatch?.queued && <><p className="small" style={{ flexBasis: '100%', margin: '6px 0' }}>Waiting for the next batch at <b>{new Date(v.oracleBatch.nextAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</b> (one import and one validation for the OU).</p>
          {ap && <button className="btn ghost wide" disabled={busy} onClick={() => act('send', { now: true }, 'Sent to Oracle now')}>Send now (urgent)</button>}</>}
        {v.status === 'POSTING' && v.oracleBatch?.group_id && <p className="small" style={{ flexBasis: '100%', margin: '6px 0' }}>In batch <span className="mono">{v.oracleBatch.group_id}</span> ({v.oracleBatch.invoices} bill(s)) · import {v.oracleBatch.import_req ?? '—'}{v.oracleBatch.validate_req ? ` · validation ${v.oracleBatch.validate_req}` : ''}</p>}
        {v.status === 'POSTING' && <RefreshButton onRefresh={load} className="btn ghost wide" />}
      </div></aside></>;
  return <>
    <div className="prow between"><span className="prow"><button className="btn sm ghost" onClick={back}>← {crumb}</button><span className="hint">{crumb} › Review bill</span></span>
      {hasDoc && <label className="chk small"><input type="checkbox" checked={beside} onChange={e => flipBeside(e.target.checked)} /> Show invoice beside</label>}</div>
    <BillHead v={v} internal />
    {/* v46d (Mitesh 30-Nov point C): the latest Oracle error on top in red – Oracle's own message and the step it failed in */}
    {(() => { const log = (v.oracleLog ?? []) as any[]; const last = log[log.length - 1];
      const e = last && (last.status === 'ERROR' || last.error) ? last : v.status === 'ORACLE_ERROR' ? [...log].reverse().find(x => x.status === 'ERROR' || x.error) : null;
      return e ? <div className="msg err" style={{ marginTop: 10 }}><b>Oracle error</b> at step <b>{e.step}</b> · {new Date(e.at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}
        {e.requestId && showIds() ? ` · request ${e.requestId}` : ''}<div className="mono small" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{e.message ?? e.error}</div></div> : null; })()}
    {msg && !(['IN_ORACLE', 'PAID', 'PART_PAID'].includes(v.status) && msg.s.startsWith('Sent to Oracle')) && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {!besideOn && TABS_BAR}
    {besideOn
      // v46e (Mitesh 30-Nov, Option A): decision bar on top of the left half, tabs and bill below; the invoice fills the right half
      ? <div className="review beside"><div className="lcol"><div className="dbar">{DECISION}</div>{TABS_BAR}<div className="stack">{body}</div></div>
          <div className="beside-pdf"><Viewer src={`/api/invoices/docs/${v.docs[0].id}`} mime={v.docs[0].mime} name={v.docs[0].file_name} /></div></div>
      : <div className="review"><div className="stack">{body}</div><div className="rcol">{DECISION}</div></div>}
  </>;
}

/** v46a: the decision panel of a PO invoice (prototype: Reject / Approve / Query supplier; rule "PO invoice: AP Finance release"). Approve releases the bill:
 *  Oracle already has the ERS invoice, so AP then keys it (Details › In Oracle). */
function PoDecision({ v, can, busy, note, setNote, act }: { v: any; can: boolean; busy: boolean; note: string; setNote: (s: string) => void; act: (p: string, b?: object, ok?: string) => void }) {
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => { api<any>(`/api/invoices/${v.id}/po`).then(p => setOpen(p.analysis.open)).catch(() => setOpen(null)); }, [v.id, v.status, v.poStage]);
  return <>
    <dl className="kv" style={{ marginTop: 8, gridTemplateColumns: '1fr' }}><div><dt>Matching</dt><dd><Pill k={v.poStage === 'READY' || ['RELEASED', 'IN_ORACLE'].includes(v.status) ? 'ok' : 'warn'}>{v.poStage === 'READY' || ['RELEASED', 'IN_ORACLE'].includes(v.status) ? 'MATCHED' : 'REVIEW_REQUIRED'}</Pill></dd></div>
      <div><dt>Submitted</dt><dd>{fmtD(v.createdAt)}</dd></div><div><dt>Rule</dt><dd>PO invoice: AP Finance release</dd></div></dl>
    {can && <>
      {open ? <p className="small" style={{ color: 'var(--warn)' }}>{open} match issue(s) still open: accept each one with a comment (3-way match tab) or approve anyway with your comment logged.</p> : null}
      <Field label="Comment / note to the supplier"><textarea rows={3} value={note} onChange={e => setNote(e.target.value)} /></Field>
      <button className="btn danger ghost wide" disabled={busy || !note.trim()} onClick={() => act('reject', { note })}>Reject</button>
      <button className="btn wide" disabled={busy || (!!open && note.trim().length < 3)} onClick={() => act('approve', { note: note || undefined }, 'Approved: released. Key the ERS invoice in Oracle as shown under Details › In Oracle once it exists.')}>Approve</button>
      <button className="btn ghost wide" disabled={busy || !note.trim()} onClick={() => act('query', { note })}>Query supplier</button></>}
    <div className="card" style={{ marginTop: 10, padding: 12 }}><div className="small hint">APPROVAL CHAIN</div>
      <p className="small" style={{ margin: '6px 0 0' }}><b>1 · AP Finance</b><br />Release to Oracle · {v.status === 'AP_REVIEW' ? 'waiting' : ['RELEASED', 'IN_ORACLE'].includes(v.status) ? 'released' : v.statusLabel}</p></div>
  </>;
}

/** How the proposed account was built (v42 G2-G6): employee on the line, product sold from the DK sales document. */
function AccountBasis({ prop }: { prop: any }) {
  if (!prop) return null;
  return <div className="note" style={{ margin: '6px 0' }}>
    <b>How the account was built:</b> {prop.notes?.length ? prop.notes.join(' · ') : prop.parts?.[0]?.basis}
    {prop.salesLookup && <div className="wrap" style={{ marginTop: 6 }}><table className="tbl compact"><thead><tr><th>Business line</th><th>Product</th><th className="num">Value sold (INR)</th><th className="num">Share</th></tr></thead>
      <tbody>{prop.salesLookup.businessLines.map((b: any, i: number) => <tr key={i}><td>{b.businessLine}</td><td className="mono">{b.product ?? '9951 (not mapped)'}</td><td className="num">{inr(b.valueInr)}</td><td className="num">{b.pct}%</td></tr>)}</tbody></table></div>}
  </div>;
}
/** A line split over several accounts (product sold, or AP's own split): parts must add up to the line. */
function SplitEditor({ parts, total, can, onChange }: { parts: any[]; total: number; can: boolean; onChange: (p: any[]) => void }) {
  const sum = parts.reduce((a, p) => a + (Number(p.amount) || 0), 0);
  const set = (i: number, k: string, x: string) => onChange(parts.map((p, j) => j === i ? { ...p, [k]: x } : p));
  return <div className="wrap"><table className="tbl"><thead><tr><th>#</th><th className="num">Amount (taxable)</th><th>GL account (9 segments)</th><th>Basis</th><th /></tr></thead>
    <tbody>{parts.map((p, i) => <tr key={i}><td>{i + 1}</td>
      <td><input aria-label={`Part ${i + 1} amount`} inputMode="decimal" style={{ width: 110 }} disabled={!can} value={p.amount} onChange={e => set(i, 'amount', e.target.value)} /></td>
      <td><input aria-label={`Part ${i + 1} account`} className="mono" style={{ minWidth: 300 }} disabled={!can} value={p.account} onChange={e => set(i, 'account', e.target.value)} /></td>
      <td className="small">{p.basis}</td>
      <td>{can && parts.length > 2 && <button className="btn sm ghost" aria-label={`Remove part ${i + 1}`} onClick={() => onChange(parts.filter((_, j) => j !== i))}>×</button>}</td></tr>)}</tbody>
    <tfoot><tr><td>Total</td><td className="num" style={{ color: Math.abs(sum - total) > 0.005 ? 'var(--fail)' : undefined }}>{inr(sum)} of {inr(total)}</td><td colSpan={3}>
      {can && <button className="btn sm ghost" onClick={() => onChange([...parts, { amount: '0', account: parts[0]?.account ?? '', basis: '' }])}>+ Part</button>}</td></tr></tfoot></table>
    <p className="hint small">Each part goes to Oracle as its own line with its share of the GST.</p></div>;
}
function SegPick({ set, value, disabled, onPick, only }: { set: string; value: string; disabled?: boolean; onPick: (v: string | null) => void; only?: string[] }) {
  const [items, setItems] = useState<{ value: string; label: string }[]>([]);
  useEffect(() => { loadLov(set).then(r => setItems(r.filter(x => !only || only.includes(x.code)).map(x => ({ value: x.code, label: x.code === x.meaning ? x.code : `${x.code} – ${x.meaning}` })))).catch(() => {}); }, [set, (only ?? []).join()]);
  return <Combo items={items} value={value} disabled={disabled} onPick={onPick} />;
}

/** Oracle tax rates for a line: blank = the default the portal picks when sending (shown here); AP may change them. */
function TaxRates({ v, line, sel, can, onChange }: { v: any; line: any; sel: any[]; can: boolean; onChange: (x: any[]) => void }) {
  if (line.gstType === 'NONE' && !v.reverseCharge) return <p className="hint" style={{ marginTop: 8 }}>No GST on this line: no India Localization tax lines.</p>;
  const rates = v.gstRates.filter((r: any) => r.rcm === !!v.reverseCharge);
  const add = (id: string) => { const r = rates.find((x: any) => String(x.id) === id); if (r) onChange([...sel, { id: r.id, rate: r.pct, amount: Math.round(line.taxable * r.pct) / 100 }]); };
  return <div style={{ marginTop: 8 }}><b className="small">Oracle tax rates</b>
    {sel.length ? <table className="tbl"><tbody>{sel.map((s: any, i: number) => <tr key={i}><td className="mono">{s.id}</td><td>{v.gstRates.find((r: any) => r.id === s.id)?.name ?? ''}</td><td className="num">{s.rate}%</td><td className="num">{inr(s.amount)}</td>
      <td>{can && <button className="btn sm ghost" onClick={() => onChange(sel.filter((_, j) => j !== i))}>×</button>}</td></tr>)}</tbody></table>
      : <p className="hint">Default when sent: {v.reverseCharge ? 'RCM ' : ''}{v.interState ? 'IGST' : 'CGST + SGST'} at the invoice rate from the Oracle list for this OU.</p>}
    {can && <div style={{ maxWidth: 360 }}><Combo items={rates.map((r: any) => ({ value: String(r.id), label: `${r.name} (${r.pct}%)` }))} value="" placeholder="Add an Oracle tax rate" onPick={x => x && add(x)} /></div>}</div>;
}

/** v46e point 4.1: the waiting approver says the bill is not theirs – it goes to AP Finance, the supplier is told. */
function NotMine({ v, onDone }: { v: any; onDone: (msg: string) => void }) {
  const [open, setOpen] = useState(false); const [why, setWhy] = useState(''); const [sug, setSug] = useState(''); const [err, setErr] = useState<string | null>(null);
  const [people, setPeople] = useState<{ value: string; label: string }[]>([]);
  useEffect(() => { if (open && !people.length) loadLov('user_approver').then(r => setPeople(r.filter(x => x.attrs?.userId && x.attrs.userId !== v.currentApproverId).map(x => ({ value: String(x.attrs.userId), label: x.meaning })))).catch(() => {}); }, [open]);
  const go = async () => { try { await api(`/api/invoices/${v.id}/not-mine`, { reason: why, suggestedUserId: sug ? Number(sug) : null }); onDone('Returned to AP Finance: they send it to the right person. The supplier is told.'); } catch (e: any) { setErr(e.message); } };
  if (!open) return <button className="btn ghost wide" onClick={() => setOpen(true)}>Not mine – return to AP</button>;
  return <div className="card" style={{ flexBasis: '100%', padding: 10, marginTop: 8, background: 'var(--soft, #f6f8f7)' }}>
    <b className="small">This bill is not mine</b>
    <Field label="Why (required)"><input value={why} onChange={e => setWhy(e.target.value)} placeholder="e.g. Taloja maintenance, not Malad admin" /></Field>
    <Field label="Right person, if you know (optional)"><Combo items={people} value={sug} onPick={x => setSug(x ?? '')} /></Field>
    {err && <div className="msg err">{err}</div>}
    <div className="prow"><button className="btn sm" disabled={why.trim().length < 3} onClick={go}>Return to AP Finance</button><button className="btn sm ghost" onClick={() => setOpen(false)}>Cancel</button></div></div>;
}

/** v46e point 4.1 / 4.3: AP Finance fixes the routing, or (policy permitting) returns the bill to the supplier. */
function RoutingFix({ v, onDone, onErr }: { v: any; onDone: (r: any, msg: string) => void; onErr: (e: string) => void }) {
  const f = v.routingFix ?? {}; const w = v.wrongRequester ?? {};
  const [to, setTo] = useState(f.suggestedId ? String(f.suggestedId) : ''); const [note, setNote] = useState('');
  const [people, setPeople] = useState<{ value: string; label: string }[]>([]);
  useEffect(() => { loadLov('user_approver').then(r => setPeople(r.filter(x => x.attrs?.userId && x.attrs.userId !== f.namedId).map(x => ({ value: String(x.attrs.userId), label: x.meaning })))).catch(() => {}); }, [f.namedId]);
  const send = async () => { try { const r = await api(`/api/invoices/${v.id}/fix-routing`, { userId: Number(to), note: note || undefined }); onDone(r, `Sent to ${people.find(p => p.value === to)?.label ?? 'the right person'} for approval`); } catch (e: any) { onErr(e.message); } };
  const ret = async () => { try { const r = await api(`/api/invoices/${v.id}/return-wrong-requester`, { note: note || undefined }); onDone(r, 'Returned to the supplier to pick the right person'); } catch (e: any) { onErr(e.message); } };
  return <div className="card" style={{ flexBasis: '100%', borderColor: 'var(--warn)', padding: 12, marginTop: 8 }}>
    <b>Routing to fix</b>
    <p className="small" style={{ margin: '4px 0' }}>{f.byName ?? 'The approver'} returned it on {f.at ? new Date(f.at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''}: “{f.reason}”.
      {f.suggestedName ? <> Suggested: <b>{f.suggestedName}</b>.</> : null}</p>
    <p className="small" style={{ margin: '4px 0' }}>Wrong selections by this supplier in {w.days ?? 90} days: <b>{w.count ?? 1}</b> (warning from {w.warnAt ?? 2}, return from {w.returnAt ?? 3}).
      {w.msme ? (w.flagged ? ' MSME, flagged "Return like non-MSME".' : ' MSME supplier: never returned.') : ''}{w.msme && w.daysLeft != null ? ` MSME 45 days: ${w.daysLeft < 0 ? `${-w.daysLeft} day(s) late` : `${w.daysLeft} day(s) left`}.` : ''}</p>
    <Field label="Send to"><Combo items={people} value={to} onPick={x => setTo(x ?? '')} /></Field>
    <Field label="Note (optional)"><input value={note} onChange={e => setNote(e.target.value)} /></Field>
    <div className="prow" style={{ gap: 8, flexWrap: 'wrap' }}><button className="btn" disabled={!to} onClick={send}>Send to this person</button>
      {w.mayReturn && <button className="btn danger ghost" onClick={ret}>Return to supplier – wrong requester</button>}</div>
  </div>;
}

/** Approval chain from the approval & GL matrix (D33): level by level; AP Finance may hand the current level to another approver. */
function ChainCard({ v, me, canReassign, onDone }: { v: any; me: Me; canReassign: boolean; onDone: () => void }) {
  const [to, setTo] = useState(''); const [why, setWhy] = useState(''); const [err, setErr] = useState<string | null>(null);
  const [people, setPeople] = useState<{ value: string; label: string }[]>([]);
  useEffect(() => { if (canReassign) loadLov('user_approver').then(r => setPeople(r.filter(x => x.attrs?.userId).map(x => ({ value: String(x.attrs.userId), label: x.meaning })))).catch(() => {}); }, [canReassign]);
  const chain: any[] = v.chain ?? [];
  const go = async () => { try { await api(`/api/invoices/${v.id}/reassign`, { userId: Number(to), note: why }); setTo(''); setWhy(''); setErr(null); onDone(); } catch (e: any) { setErr(e.message); } };
  return <div className="card"><div className="sec-title"><h3>Approval</h3>{v.matrix ? <span className="small">Matrix row: {v.matrix.expenseType}</span> : v.matrixOptions?.length ? <span className="small">{v.matrixOptions.length} matrix rows: first approver picks</span> : <Pill k="warn">No matrix row</Pill>}</div>
    {chain.length ? <table className="tbl"><thead><tr><th>Level</th><th>Approver</th><th>Status</th><th>When</th><th>Note</th></tr></thead><tbody>
      {chain.map((c, i) => <tr key={i}><td>{c.level || 'Routing'}</td><td>{c.name}{c.userId ? '' : <span className="small" style={{ color: 'var(--fail)' }}> · no portal login</span>}{c.userId === me.id ? ' (you)' : ''}</td>
        <td>{c.status === 'APPROVED' ? <Pill k="ok">Approved</Pill> : c.userId === v.currentApproverId && v.status === 'PENDING_APPROVAL' ? <Pill k="info">Waiting</Pill> : <Pill k="">To come</Pill>}</td>
        <td>{c.at ? new Date(c.at).toLocaleString('en-IN') : ''}</td><td className="small">{c.note ?? ''}</td></tr>)}</tbody></table> : <p className="hint">No approver.</p>}
    {canReassign && <div className="prow" style={{ marginTop: 10, alignItems: 'end', gap: 8 }}>
      <div style={{ minWidth: 240 }}><Field label="Reassign the waiting level to"><Combo items={people} value={to} onPick={x => setTo(x ?? '')} /></Field></div>
      <div style={{ flex: 1 }}><Field label="Reason"><input value={why} onChange={e => setWhy(e.target.value)} /></Field></div>
      <button className="btn ghost" disabled={!to || why.trim().length < 3} onClick={go}>Reassign</button></div>}
    {err && <div className="msg err">{err}</div>}</div>;
}

function MsmeDue({ d }: { d: string }) {
  const left = daysFromToday(d) ?? 0;   // v48a point 5: India calendar
  return <Pill k={left <= 7 ? 'bad' : 'warn'}>{fmtD(d)}{left < 0 ? ` (${-left}d late)` : ` (${left}d)`}</Pill>;
}

// ------------------------------------------------------------------ AP: Accounting pending (Mitesh 24-Nov 11:21-11:24)
/** Non-PO bills whose accounting AP has not finalised yet, at any stage after submission. Pending (no account) first, then proposed. */
export function AccountingPending({ open }: { open: (id: number) => void }) {
  const [rows, setRows] = useState<any[] | null>(null); const [err, setErr] = useState(''); const [q, setQ] = useState('');
  useEffect(() => { api<any[]>('/api/accounting-pending').then(setRows).catch(e => setErr(e.message)); }, []);
  if (err) return <div className="msg err">{err}</div>;
  if (!rows) return null;
  const list = rows.filter(r => !q || [r.ref, r.supplier, r.invoiceNum].join(' ').toLowerCase().includes(q.toLowerCase()));
  return <>
    <div className="head"><div><h1>Accounting pending</h1><p className="sub">Non-PO bills whose accounting AP has not finalised. The portal proposes the account at submission; AP checks and saves it on the bill's Accounting &amp; tax tab – at any stage, also while the bill is with the approvers (approvers never see the accounting). The month-end provision uses the proposed account until AP finalises it; bills with accounting pending are exceptions there.</p></div></div>
    <div className="tiles" style={{ marginBottom: 12 }}>
      <div className="tile"><span className="small">Bills</span><b>{rows.length}</b></div>
      <div className="tile"><span className="small">Lines with no account</span><b>{rows.reduce((a, r) => a + r.pending, 0)}</b></div>
      <div className="tile"><span className="small">Lines proposed, not finalised</span><b>{rows.reduce((a, r) => a + r.proposed, 0)}</b></div></div>
    <DataTable id="acctq" title="Accounting pending" rows={list} sticky={2} onRow={r => open(r.id)} empty="Nothing pending: every bill's accounting is finalised." cols={[
      { key: 'statusLabel', label: 'Stage' }, { key: 'ref', label: 'Reference', render: r => <span className="mono small">{r.ref}</span> },
      { key: 'supplier', label: 'Supplier' }, { key: 'invoiceNum', label: 'Invoice', render: r => <span className="small mono">{r.invoiceNum}</span> },
      { key: 'invoiceDate', label: 'Invoice date', date: true }, { key: 'taxable', label: 'Taxable', num: true, total: true },
      { key: 'pending', label: 'Lines', value: r => r.pending, render: r => <span className="small">{r.pending > 0 && <Pill k="bad">{r.pending} pending</Pill>} {r.proposed > 0 && <Pill k="warn">{r.proposed} proposed</Pill>} <span className="hint">of {r.lines}</span></span> },
      { key: 'submittedAt', label: 'Submitted', date: true }]} />
  </>;
}
