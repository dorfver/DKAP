import { DraftList, useDrafts } from '../components/Drafts';
import { PagedRows } from '../components/Paged';
// Release 3, option A: non-PO invoices, built to the prototype (vupload, vinv, inbox / done, apq / allinv, reviewPage):
//   Supplier:  Submit invoice (file left, header / lines / checks right) · My invoices (status, queries, resubmit)
//   Approver:  My approvals · Approved by me (review page with Approve / Query / Reject)
//   AP Finance: AP review queue · Bills (review page: Details, Invoice PDF, Checks, Accounting & tax, History; Send to Oracle)
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, has, type Me } from '../api';
import { type Check, CheckTable, Field, HistoryCard, Pill, Select, fileToUpload, fmtD, pillKind, worst } from '../components/Ui';
import { Combo, loadLov } from '../components/Lov';
import { BillFacts, DocsCard, LateGstCard, LdOnBill, PaymentsCard, QueriesCard, TdsCard } from './NonPO';

const inr = (n: number) => '₹' + (Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const KIND: Record<string, string> = { PENDING_APPROVAL: 'info', QUERY: 'warn', SUPPLIER_CONFIRM: 'warn', AP_REVIEW: 'info', POSTING: 'info', ORACLE_ERROR: 'bad', IN_ORACLE: 'ok', REJECTED: 'bad', CANCELLED: '' };
const St = ({ s, label }: { s: string; label: string }) => <Pill k={KIND[s] ?? ''}>{label}</Pill>;
const FLOW = ['Submitted', 'Approved', 'AP review', 'In Oracle'];
const flowAt = (s: string) => ({ PENDING_APPROVAL: 0, QUERY: 0, AP_REVIEW: 2, POSTING: 2, ORACLE_ERROR: 2, IN_ORACLE: 3 } as Record<string, number>)[s] ?? -1;
function Flow({ s }: { s: string }) {
  const at = flowAt(s);
  return <div className="steps">{FLOW.map((f, n) => <button key={f} disabled className={n < at || (n === at && s === 'IN_ORACLE') ? 'done' : ''} aria-current={n === at ? 'step' : undefined}>{f}</button>)}</div>;
}
const HIST: Record<string, string> = { INVOICE_SUBMITTED: 'Submitted', INVOICE_RESUBMITTED: 'Corrected and submitted again', INVOICE_APPROVE: 'Approved', INVOICE_QUERY: 'Query to supplier',
  INVOICE_REJECT: 'Rejected', INVOICE_WITHDRAWN: 'Withdrawn by supplier', INVOICE_CODED: 'Accounting saved', INVOICE_SENT_TO_ORACLE: 'Sent to Oracle',
  INVOICE_ORACLE_RETRY: 'Oracle retry', INVOICE_IN_ORACLE: 'In Oracle', INVOICE_ORACLE_ERROR: 'Oracle error', INVOICE_REASSIGNED: 'Approver reassigned',
  INVOICE_LATE_GST_ACCEPTED: 'Supplier accepted without GST', INVOICE_LATE_GST_DECLINED: 'Supplier declined (late GST)', INVOICE_DOC_ADDED: 'Document added',
  INVOICE_INTERNAL_QUERY: 'Internal question', INVOICE_QUERY_ANSWERED: 'Internal question answered', LD_MEMO_RAISED: 'LD debit memo raised', ADVANCE_REQUESTED: 'Advance requested',
  RECURRING_BILL_MADE: 'Prepared from the recurring schedule' };

/** The invoice copy: PDF in a frame, an image as an image (prototype viewer()). */
export function Viewer({ src, mime, name }: { src: string | null; mime?: string; name?: string }) {
  if (!src) return <div className="card viewer empty"><p className="hint">The invoice copy appears here once you attach it.</p></div>;
  return <div className="card viewer"><div className="prow between"><b className="small">{name ?? 'Invoice copy'}</b><a className="small" href={src} target="_blank" rel="noreferrer">Open in a new tab</a></div>
    {mime?.startsWith('image/') ? <img src={src} alt="Invoice copy" style={{ maxWidth: '100%' }} /> : <iframe title="Invoice copy" src={src} style={{ width: '100%', height: '70vh', border: 0 }} />}</div>;
}

// ------------------------------------------------------------------ Supplier: Submit invoice
type Line = { description: string; hsnSac: string; qty: string; uom: string; rate: string; gstType: string; gstRate: string;
  salesDocNo?: string; salesDocType?: string; importRef?: string; importRefType?: string; lrNo?: string; vehicleNo?: string; ewayBill?: string;
  employeeCode?: string; travellerName?: string; period?: string; reimbursement?: boolean; showRefs?: boolean };
const newLine = (): Line => ({ description: '', hsnSac: '', qty: '1', uom: 'Nos', rate: '', gstType: 'CGST+SGST', gstRate: '18' });
const REF_KEYS = ['salesDocNo', 'importRef', 'lrNo', 'vehicleNo', 'ewayBill', 'employeeCode', 'travellerName', 'period'];

type Up = { fileName: string; mime: string; base64: string; url: string; readingId?: number };

// v42: R4 fields (confirm against the image unless the signed e-invoice QR gave them, R5) and where each came from
const R4: [string, string][] = [['invoiceNum', 'Invoice number'], ['invoiceDate', 'Invoice date'], ['supplierGstin', 'Your GSTIN'], ['dkGstin', 'Dorf Ketal GSTIN'],
  ['taxable', 'Taxable value'], ['gst', 'GST amount'], ['total', 'Invoice total']];
const SRC_KEY: Record<string, string> = { invoice_number: 'invoiceNum', invoice_date: 'invoiceDate', seller_gstin: 'supplierGstin', buyer_gstin: 'dkGstin',
  total_amount: 'total', taxable_amount: 'taxable', cgst: 'gst', igst: 'gst' };
const SRC_LABEL: Record<string, string> = { QR: 'Signed e-invoice QR', TEXT: 'PDF text layer', AI: 'AI reading', TYPED: 'Typed' };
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
    const qty = Number(l.quantity) || 1; const amt = Number(l.amount) || 0;
    const rate = l.rate != null && Math.abs(Number(l.rate) * qty - amt) < 1 ? Number(l.rate) : (qty ? amt / qty : amt);
    const pass = !!l.reimbursement;
    const ln: Line = { description: n(l.description).slice(0, 240), hsnSac: n(l.hsn_sac).replace(/\D/g, ''), qty: String(qty), uom: n(l.uom) || 'Nos', rate: String(Math.round(rate * 10000) / 10000),
      gstType: pass ? 'NONE' : gstType, gstRate: String(pass ? 0 : (l.gst_rate_percent ?? hdrPct)),
      salesDocNo: n(l.sales_doc_no), importRef: n(l.import_ref), importRefType: n(l.import_ref_type), lrNo: n(l.lr_no), vehicleNo: n(l.vehicle_no), ewayBill: n(l.eway_bill),
      employeeCode: n(l.employee_code), travellerName: n(l.traveller_name), period: n(l.period), reimbursement: pass };
    ln.showRefs = REF_KEYS.some(k => (ln as any)[k]);
    return ln;
  });
  return { ...base, docType: DOCMAP[String(res.document_type ?? '').toLowerCase()] ?? 'Tax Invoice', invoiceNum: n(res.invoice_number).slice(0, 30),
    invoiceDate: /^\d{4}-\d{2}-\d{2}$/.test(n(res.invoice_date)) ? res.invoice_date : '', reverseCharge: !!res.reverse_charge, irn: n(res.irn),
    supGstSiteId: site ? site.id : base.supGstSiteId, ouLocationId: locs.length === 1 ? locs[0].id : base.ouLocationId,
    poNumber: n(res.po_number), dkInternalRef: n(res.dk_internal_ref), ackNo: n(res.ack_no), ackDate: /^\d{4}-\d{2}-\d{2}$/.test(n(res.ack_date)) ? res.ack_date : '',
    ewayBill: n(res.eway_bill), currency: n(res.currency).toUpperCase() || 'INR', supplierCountry: n(res.supplier_country), roundOff: String(Number(res.round_off) || 0),
    lines: lines.length ? lines : base.lines };
}

/** In-page panel "AI reading" (prototype MODALS.ai, shown in the page: no pop-ups). */
export function ReadingPanel({ r, onClose }: { r: any; onClose: () => void }) {
  const [t, setT] = useState('read');
  const res = r.result ?? {};
  const rows: [string, any][] = [['Supplier', res.seller_name], ['Supplier GSTIN', res.seller_gstin], ['Dorf Ketal GSTIN (bill-to)', res.buyer_gstin], ['Invoice number', res.invoice_number],
    ['Invoice date', res.invoice_date], ['PO number', res.po_number], ['Dorf Ketal reference (stamp)', res.dk_internal_ref], ['IRN', res.irn], ['Taxable value', res.taxable_amount],
    ['CGST / SGST / IGST', [res.cgst, res.sgst, res.igst].map(x => x ?? 0).join(' / ')], ['Pass-through', res.reimbursement_amount], ['Total', res.total_amount], ['Currency', res.currency]];
  return <div className="card"><div className="sec-title"><h3>Reading of your file</h3><button className="btn sm ghost" onClick={onClose}>Hide</button></div>
    <div className="steps" role="tablist" style={{ marginTop: 8 }}>{[['read', 'Read from the file'], ['src', 'Where each value came from'], ['chk', 'Checks']].map(([k, l]) =>
      <button key={k} aria-current={t === k ? 'step' : undefined} onClick={() => setT(k)}>{l}</button>)}</div>
    {t === 'read' && <><dl className="kv kv2" style={{ marginTop: 10 }}>{rows.filter(([, x]) => x !== undefined && x !== null && x !== '').map(([k, x]) => <div key={k}><dt>{k}</dt><dd className="mono small">{String(x)}</dd></div>)}</dl>
      <p className="hint small">{(res.lines ?? []).length} line(s) read. {res.notes ? `Note: ${res.notes}` : ''}</p></>}
    {t === 'src' && <div className="wrap" style={{ marginTop: 10 }}><table className="tbl compact"><thead><tr><th>Field</th><th>Source</th></tr></thead>
      <tbody>{Object.entries(r.sources ?? {}).filter(([k]) => k !== 'lines').map(([k, x]) => <tr key={k}><td>{r.fieldLabels?.[k] ?? k.replace(/_/g, ' ')}</td>
        <td>{x === 'QR' ? <span className="verified">VERIFIED · QR</span> : SRC_LABEL[String(x)] ?? String(x)}</td></tr>)}</tbody></table>
      <p className="hint small" style={{ marginTop: 6 }}>Pages: {r.pages ?? '—'}{r.pagesSent ? ` (sent to AI: ${r.pagesSent}; T = text, I = image)` : ''} · {r.model ? `AI model ${r.model}${r.fallback ? ' (second reading)' : ''}` : 'AI not used'} · {r.wallSeconds ?? '—'} s.
        {r.qr ? ' The e-invoice QR signature is checked once the IRP public keys are set up.' : ''}</p></div>}
    {t === 'chk' && <div style={{ marginTop: 10 }}><CheckTable checks={r.checks ?? []} empty="Nothing to flag in the reading." /></div>}
  </div>;
}
/** via (v42 Indexer): the same page, filled for the supplier the indexer linked; endpoints under /api/indexer/items/:id. */
export function SubmitInvoice({ edit, done, preset, onDiscard, onBack, via }: { edit?: any; done?: (id: number, ref?: string) => void; preset?: Up; onDiscard?: () => void; onBack?: () => void; via?: string }) {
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
  const readingId = edit ? edit.readingId ?? null : preset?.readingId ?? null;
  const sources: Record<string, string> = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(reading?.sources ?? {})) { const m = SRC_KEY[k]; if (m && (out[m] !== 'AI' || v === 'QR')) out[m] = String(v); }
    if (out.gst !== 'QR') out.gst = reading ? 'AI' : 'TYPED';
    return out;
  }, [reading]);
  const [supp, setSupp] = useState<{ fileName: string; mime: string; base64: string; docName: string }[]>([]);
  const [suppName, setSuppName] = useState('');
  const [pv, setPv] = useState<{ checks: Check[]; totals: { taxable: number; gst: number; total: number }; lines: any[] } | null>(null);
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  // Save (Mitesh 24-Nov): the typed header and lines are kept for this file; opening the same file again offers them back
  const dr = useDrafts<{ d: any; file: string | null }>(via ? 'bill_entry' : 'invoice');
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
    setD((x: any) => { const nx = prefillFrom(reading.result ?? {}, setup, x); init0.current = nx; return nx; });
  }, [reading, setup, edit]);
  const body = useMemo(() => ({ ...d, roundOff: Number(d.roundOff) || 0, supGstSiteId: d.supGstSiteId || null, ouLocationId: d.ouLocationId || null, requesterId: d.requesterId || null,
    docNames: supp.map(x => x.docName), readingId, fieldSources: readingId ? sources : undefined, confirmedFields: confirmed,
    readTotal: reading?.result?.total_amount ?? null, ackDate: d.ackDate || '',
    lines: d.lines.map(({ showRefs, ...l }: Line) => ({ ...l, qty: Number(l.qty) || 0, rate: Number(l.rate) || 0, gstRate: l.gstType === 'NONE' ? 0 : Number(l.gstRate) || 0,
      salesDocType: l.salesDocType || null, importRefType: l.importRefType || null })) }), [d, supp, readingId, sources, confirmed, reading]);
  useEffect(() => {                                    // live checks while typing (as registration, 400 ms)
    if (!setup) return;
    const t = setTimeout(() => api(via ? `${via}/preview` : '/api/supplier/invoices/preview', { draft: body, hasDoc: !!file || !!edit?.docs?.length || !!readingId, id: edit?.id }).then(setPv).catch(() => {}), 400);
    return () => clearTimeout(t);
  }, [body, file, setup, edit]);
  if (!setup) return msg ? <div className="msg err">{msg.s}</div> : null;
  const set = (k: string, v: any) => setD((x: any) => ({ ...x, [k]: v }));
  const setL = (n: number, k: keyof Line, v: string) => setD((x: any) => ({ ...x, lines: x.lines.map((l: Line, i: number) => i === n ? { ...l, [k]: v } : l) }));
  const tag = (k: string) => !readingId ? null : sources[k] === 'QR' ? <span className="verified">VERIFIED · QR</span>
    : <label className="mustc"><input type="checkbox" checked={confirmed.includes(k)} onChange={e => setConfirmed(c => e.target.checked ? [...c, k] : c.filter(x => x !== k))} /> CONFIRM</label>;
  const lbl = (text: string, k: string) => <>{text} {tag(k)}</>;
  const setR = (n: number, k: keyof Line, v: any) => setD((x: any) => ({ ...x, lines: x.lines.map((l: Line, i: number) => i === n ? { ...l, [k]: v } : l) }));
  const loc = setup.locations.find((l: any) => l.id === d.ouLocationId);
  const people = setup.people.filter((p: any) => !loc || p.orgId == null || p.orgId === loc.orgId);
  const fails = (pv?.checks ?? []).filter(c => c.result === 'FAIL').length;
  const onFile = async (f: File) => { const u = await fileToUpload(f); setFile({ ...u, url: URL.createObjectURL(f) }); };
  const submit = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = edit ? await api(`/api/supplier/invoices/${edit.id}`, { draft: body, file: file ? { fileName: file.fileName, mime: file.mime, base64: file.base64 } : undefined, supporting: supp }, 'PUT')
                     : await api(via ? `${via}/submit` : '/api/supplier/invoices', { draft: body, file: file && !(readingId && file === preset) ? { fileName: file.fileName, mime: file.mime, base64: file.base64 } : undefined, supporting: supp });
      setMsg({ t: 'ok', s: via ? `Bill ${r.ref} created for the supplier. It goes to ${r.requester ?? 'the approver'} for approval.` : `Submitted as ${r.ref}. It goes to ${r.requester ?? 'Dorf Ketal'} for approval; follow it under My invoices.` });
      await dr.done(); done?.(r.id, r.ref);
    } catch (e: any) { setMsg({ t: 'err', s: e.message }); } finally { setBusy(false); }
  };
  const credit = ['Credit Note', 'Debit Note'].includes(d.docType);
  const mineSaved = dr.list.filter(x => !edit && (!file || !x.data.file || x.data.file === file.fileName));
  return <>
    {onBack && <div className="crumb"><button className="btn ghost sm" onClick={onBack}>← Invoices to submit</button></div>}
    <div className="head"><div><h1>{edit ? `Correct invoice ${edit.invoiceNum}` : 'Check invoice details'}</h1>
      <p className="sub">{edit ? 'Correct the invoice and submit it again.' : readingId ? <>Read by the portal from your file. Tick <span className="mustc">CONFIRM</span> on the main fields after checking them against the image; fields from the signed e-invoice QR show <span className="verified">VERIFIED · QR</span>. Dorf Ketal reviews the rest. Changes you make are logged.</> : 'Check the header and lines against the image of your invoice and type what is printed. Non-PO invoice: it goes to the Dorf Ketal person who used the service, then to Accounts Payable. The checks run as you type; changes are logged.'}</p>
      {reading?.status === 'DONE' && !showRead && <button className="btn sm" onClick={() => setShowRead(true)}>Show the reading</button>}</div>
      {onDiscard && <button className="btn ghost" onClick={onDiscard}>Discard</button>}</div>
    {edit?.note && <div className="note warn"><b>Query from Dorf Ketal:</b> {edit.note}</div>}
    {readingId && reading && ['QUEUED', 'READING'].includes(reading.status) && <div className="card proc"><div className="orb" aria-hidden="true" /><div><b>Reading your invoice…</b>
      <div className="hint small">E-invoice QR, then the text of the PDF, then AI for scans. You can start checking the image meanwhile; the fields fill in when the reading is done.</div></div></div>}
    {reading?.status === 'FAILED' && <div className="msg warn">The file could not be read automatically ({reading.error}). Please type the details.</div>}
    {reading?.status === 'DONE' && showRead && <ReadingPanel r={reading} onClose={() => setShowRead(false)} />}
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="split inv">
      <div className="side-col">
        <div className="drop"><p>{file ? file.fileName : edit?.docs?.length ? `${edit.docs[0].file_name} (attached)` : 'Attach the invoice PDF or image'}</p>
          <label className="btn sm">{file || edit?.docs?.length ? 'Replace file' : 'Choose file'}<input type="file" hidden accept=".pdf,.jpg,.jpeg,.png" onChange={e => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} /></label>
          <p className="hint">PDF, JPG or PNG, up to the size limit Finance sets.</p></div>
        <Viewer src={file?.url ?? (edit?.docs?.length ? `/api/invoices/docs/${edit.docs[0].id}` : null)} mime={file?.mime ?? edit?.docs?.[0]?.mime} name={file?.fileName} />
        <div className="card"><h3>Supporting documents</h3><p className="hint">Timesheet, delivery proof, agreement, work completion certificate: whatever Dorf Ketal needs for this kind of bill.</p>
          {supp.map((x, i) => <div key={i} className="prow between small"><span>{x.docName}: {x.fileName}</span><button className="btn sm ghost" aria-label={`Remove ${x.docName}`} onClick={() => setSupp(supp.filter((_, j) => j !== i))}>×</button></div>)}
          <div className="prow" style={{ gap: 8, marginTop: 6 }}><input placeholder="Document name, e.g. Timesheet" value={suppName} onChange={e => setSuppName(e.target.value)} style={{ flex: 1 }} />
            <label className={`btn sm ${suppName.trim() ? '' : 'disabled'}`}>Attach<input type="file" hidden disabled={!suppName.trim()} accept=".pdf,.jpg,.jpeg,.png" onChange={async e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) { const u = await fileToUpload(f); setSupp(s => [...s, { ...u, docName: suppName.trim() }]); setSuppName(''); } }} /></label></div></div>
      </div>
      <div className="side-col">
        <div className="card"><h3>Header</h3><div className="form" style={{ marginTop: 10 }}>
          <Field label="Invoice type" req><Select placeholder={null} value={d.docType} onChange={v => set('docType', v)} options={setup.docTypes} /></Field>
          <Field label={lbl('Invoice number', 'invoiceNum')} req><input value={d.invoiceNum} maxLength={30} onChange={e => set('invoiceNum', e.target.value)} /></Field>
          <Field label={lbl('Invoice date', 'invoiceDate')} req><input type="date" value={d.invoiceDate} onChange={e => set('invoiceDate', e.target.value)} /></Field>
          <Field label="Reverse charge" hint="Yes only when Dorf Ketal pays the GST (no GST on your invoice)."><Select placeholder={null} value={d.reverseCharge ? 'Yes' : 'No'} onChange={v => set('reverseCharge', v === 'Yes')} options={['No', 'Yes']} /></Field>
          <Field label={lbl('Your GSTIN on the invoice', 'supplierGstin')} req><Select value={d.supGstSiteId ? String(d.supGstSiteId) : ''} onChange={v => set('supGstSiteId', v ? Number(v) : null)} options={setup.gstSites.map((g: any) => ({ value: String(g.id), label: g.label }))} /></Field>
          <Field label={lbl('Dorf Ketal GSTIN / location billed', 'dkGstin')} req><Select value={d.ouLocationId ? String(d.ouLocationId) : ''} onChange={v => set('ouLocationId', v ? Number(v) : null)} options={setup.locations.map((l: any) => ({ value: String(l.id), label: l.label }))} /></Field>
          <Field label="Dorf Ketal person who used the service" req hint="The invoice goes to this person for approval.">
            <Combo items={people.map((p: any) => ({ value: String(p.id), label: `${p.name}${p.unit ? ` · ${p.unit}` : ''}` }))} value={d.requesterId ? String(d.requesterId) : ''}
              emptyText="No Dorf Ketal approver for this location yet; ask your Dorf Ketal contact" onPick={v => set('requesterId', v ? Number(v) : null)} /></Field>
          <Field label="IRN (e-invoice)" hint="From the QR code, if your invoice is an e-invoice."><input value={d.irn ?? ''} maxLength={64} onChange={e => set('irn', e.target.value)} /></Field>
          <Field label="PO number" hint="Dorf Ketal purchase order number, if the invoice quotes one."><input value={d.poNumber ?? ''} maxLength={30} onChange={e => set('poNumber', e.target.value)} /></Field>
          <Field label="E-way bill no."><input value={d.ewayBill ?? ''} maxLength={20} onChange={e => set('ewayBill', e.target.value)} /></Field>
          <Field label="Ack no. (e-invoice)"><input value={d.ackNo ?? ''} maxLength={30} onChange={e => set('ackNo', e.target.value)} /></Field>
          <Field label="Ack date"><input type="date" value={d.ackDate ?? ''} onChange={e => set('ackDate', e.target.value)} /></Field>
          <Field label="Currency"><Select placeholder={null} value={d.currency || 'INR'} onChange={v => set('currency', v)} options={['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD', 'JPY', 'CNY']} /></Field>
          {d.currency && d.currency !== 'INR' && <Field label="Supplier country" req><input value={d.supplierCountry ?? ''} maxLength={60} onChange={e => set('supplierCountry', e.target.value)} /></Field>}
          {d.dkInternalRef && <Field label="Dorf Ketal reference on the copy" hint="A Dorf Ketal stamp found on the file; kept apart from your invoice number."><input readOnly className="ro" value={d.dkInternalRef} /></Field>}
          {credit && <><Field label="Original invoice number" req><input value={d.origInvoiceNum ?? ''} onChange={e => set('origInvoiceNum', e.target.value)} /></Field>
            <Field label="Original invoice date" req><input type="date" value={d.origInvoiceDate ?? ''} onChange={e => set('origInvoiceDate', e.target.value)} /></Field></>}
          <Field full label="Description" hint="What the invoice is for (shown to Dorf Ketal)."><input value={d.description ?? ''} maxLength={200} onChange={e => set('description', e.target.value)} /></Field>
        </div></div>
        <div className="card"><div className="sec-title"><h3>Lines</h3><button className="btn sm" onClick={() => set('lines', [...d.lines, newLine()])}>+ Add line</button></div>
          <div className="wrap"><table className="tbl"><thead><tr><th>#</th><th>Description</th><th>HSN / SAC</th><th className="num">Qty</th><th>UOM</th><th className="num">Rate</th><th className="num">Taxable</th><th>GST</th><th>%</th><th className="num">GST amt</th><th /></tr></thead>
            <tbody>{d.lines.map((l: Line, n: number) => { const c = pv?.lines?.[n]; return <tr key={n}><td>{n + 1}</td>
              <td><input aria-label={`Description ${n + 1}`} style={{ minWidth: 180 }} value={l.description} onChange={e => setL(n, 'description', e.target.value)} /></td>
              <td><input aria-label={`HSN / SAC ${n + 1}`} className="mono" style={{ width: 86 }} value={l.hsnSac} onChange={e => setL(n, 'hsnSac', e.target.value.replace(/\D/g, ''))} /></td>
              <td><input aria-label={`Quantity ${n + 1}`} inputMode="decimal" style={{ width: 56 }} value={l.qty} onChange={e => setL(n, 'qty', e.target.value)} /></td>
              <td><input aria-label={`UOM ${n + 1}`} style={{ width: 52 }} value={l.uom} onChange={e => setL(n, 'uom', e.target.value)} /></td>
              <td><input aria-label={`Rate ${n + 1}`} inputMode="decimal" style={{ width: 90 }} value={l.rate} onChange={e => setL(n, 'rate', e.target.value)} /></td>
              <td className="num">{inr(c?.taxable ?? 0)}</td>
              <td style={{ minWidth: 120 }}><Select placeholder={null} value={l.gstType} onChange={v => setL(n, 'gstType', v)} options={setup.gstTypes} /></td>
              <td><input aria-label={`GST rate ${n + 1}`} inputMode="decimal" style={{ width: 56 }} disabled={l.gstType === 'NONE'} value={l.gstType === 'NONE' ? '0' : l.gstRate} onChange={e => setL(n, 'gstRate', e.target.value)} /></td>
              <td className="num">{inr(c?.gstAmount ?? 0)}</td>
              <td style={{ whiteSpace: 'nowrap' }}><button className="btn sm ghost" aria-expanded={!!l.showRefs} onClick={() => setR(n, 'showRefs', !l.showRefs)}>{l.showRefs ? 'Refs ▴' : 'Refs ▾'}</button>
                {d.lines.length > 1 && <button className="btn sm ghost" aria-label={`Remove line ${n + 1}`} onClick={() => set('lines', d.lines.filter((_: any, i: number) => i !== n))}>×</button>}</td></tr>; })}</tbody></table></div>
          {d.lines.map((l: Line, n: number) => l.showRefs && <div key={`r${n}`} className="refs"><b className="small">Line {n + 1} references</b>
            <div className="form" style={{ gridTemplateColumns: 'repeat(4, minmax(0,1fr))', marginTop: 6 }}>
              <Field label="Dorf Ketal sales / GST / custom / commercial invoice no." hint="Freight outward, export, detention"><input value={l.salesDocNo ?? ''} maxLength={40} onChange={e => setR(n, 'salesDocNo', e.target.value)} /></Field>
              <Field label="Import reference"><input value={l.importRef ?? ''} maxLength={40} onChange={e => setR(n, 'importRef', e.target.value)} /></Field>
              <Field label="Import reference type"><Select value={l.importRefType ?? ''} onChange={v => setR(n, 'importRefType', v)} options={[{ value: 'BL', label: 'Bill of lading' }, { value: 'AWB', label: 'Air waybill' }, { value: 'BOE', label: 'Bill of entry' }, { value: 'CONSIGNMENT', label: 'Import consignment' }, { value: 'JOB', label: 'Job number' }, { value: 'CONTAINER', label: 'Container' }]} /></Field>
              <Field label="LR / consignment note no."><input value={l.lrNo ?? ''} maxLength={40} onChange={e => setR(n, 'lrNo', e.target.value)} /></Field>
              <Field label="Vehicle no."><input value={l.vehicleNo ?? ''} maxLength={20} onChange={e => setR(n, 'vehicleNo', e.target.value)} /></Field>
              <Field label="E-way bill no."><input value={l.ewayBill ?? ''} maxLength={20} onChange={e => setR(n, 'ewayBill', e.target.value)} /></Field>
              <Field label="Dorf Ketal employee code" hint="Travel / hotel: the traveller"><input value={l.employeeCode ?? ''} maxLength={20} onChange={e => setR(n, 'employeeCode', e.target.value.toUpperCase())} /></Field>
              <Field label="Traveller / guest name"><input value={l.travellerName ?? ''} maxLength={80} onChange={e => setR(n, 'travellerName', e.target.value)} /></Field>
              <Field label="Period (month)" hint="Rent, storage, monthly services"><input type="month" value={l.period ?? ''} onChange={e => setR(n, 'period', e.target.value)} /></Field>
              <Field label="Pass-through (no GST)"><label className="chk"><input type="checkbox" checked={!!l.reimbursement} onChange={e => setD((x: any) => ({ ...x, lines: x.lines.map((y: Line, i: number) => i === n ? { ...y, reimbursement: e.target.checked, gstType: e.target.checked ? 'NONE' : y.gstType } : y) }))} /> Reimbursement at actual</label></Field>
            </div></div>)}
          <dl className="kv kv2" style={{ marginTop: 10 }}>
            <div><dt>Taxable value {tag('taxable')}</dt><dd>{inr(pv?.totals.taxable ?? 0)}</dd></div><div><dt>GST {tag('gst')}</dt><dd>{inr(pv?.totals.gst ?? 0)}</dd></div>
            <div><dt>Round off</dt><dd><input aria-label="Round off" inputMode="decimal" style={{ width: 90 }} value={d.roundOff} onChange={e => set('roundOff', e.target.value)} /></dd></div>
            <div><dt><b>Invoice total</b> {tag('total')}</dt><dd><b>{inr(pv?.totals.total ?? 0)}</b>{reading?.result?.total_amount != null && Math.abs(Number(reading.result.total_amount) - (pv?.totals.total ?? 0)) > 1 && <div className="small" style={{ color: 'var(--warn)' }}>File shows {inr(reading.result.total_amount)}</div>}</dd></div></dl></div>
        <div className="card"><div className="sec-title"><h3>Checks before submit</h3><Pill k={pillKind(worst(pv?.checks ?? []))}>{fails ? `${fails} to fix` : 'Ready'}</Pill></div><CheckTable checks={pv?.checks ?? []} /></div>
        <div className="card prow between"><span className="hint">{fails ? 'Fix the failed checks to submit.' : 'Warnings go with the invoice to Dorf Ketal Finance.'}</span>
          <span className="prow" style={{ gap: 8 }}><button className="btn ghost" disabled={busy} onClick={() => { setD(init0.current); setFile(preset ?? null); setSupp([]); setConfirmed([]); setMsg(null); dr.setId(null); }}>Cancel</button>
          {!edit && <button className="btn ghost" disabled={busy} onClick={() => dr.save(`${d.invoiceNum || 'No invoice number yet'}${file ? ` · ${file.fileName}` : ''}`, { d, file: file?.fileName ?? null })}>Save</button>}
          <button className="btn primary" disabled={busy || fails > 0} onClick={submit}>{busy ? 'Submitting…' : edit ? 'Submit again' : 'Submit invoice'}</button></span></div>
        {dr.note && <div className="small">{dr.note}</div>}
        {mineSaved.length > 0 && <DraftList d={{ ...dr, list: mineSaved }} what="invoice" onOpen={x => setD(x.d)} />}
      </div>
    </div>
  </>;
}

// ------------------------------------------------------------------ Supplier: Submit invoice (prototype vupload, v41)
/** Step 1: drop one or several invoice files. Step 2: each file is checked and submitted on its own page (Check invoice details),
 *  then the next one opens. Mitesh 23-Nov: "it can have multiple invoices also". */
export function UploadInvoices({ done }: { done: () => void }) {
  type Q = { key: number; file: Up; state: 'TO_CHECK' | 'SUBMITTED'; ref?: string };
  const [queue, setQueue] = useState<Q[]>([]); const [open, setOpen] = useState<number | null>(null); const [drag, setDrag] = useState(false);
  const [err, setErr] = useState('');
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
    if (ok.length === 1 && !queue.some(x => x.state === 'TO_CHECK')) setOpen(ok[0].key);
  };
  const cur = queue.find(x => x.key === open);
  if (cur && cur.state === 'TO_CHECK') return <SubmitInvoice key={cur.key} preset={cur.file}
    onBack={() => setOpen(null)}
    onDiscard={() => { setQueue(q => q.filter(x => x.key !== cur.key)); setOpen(null); }}
    done={(_id, ref) => {
      const next = queue.find(x => x.key !== cur.key && x.state === 'TO_CHECK');
      setQueue(q => q.map(x => x.key === cur.key ? { ...x, state: 'SUBMITTED', ref } : x));
      setOpen(next ? next.key : null);
    }} />;
  const left = queue.filter(x => x.state === 'TO_CHECK').length;
  return <>
    <div className="head"><div><h1>Submit invoice</h1><p className="sub">Upload your invoice PDF or image – one or several at once. You then check the header and lines of each against its image and submit it.</p></div></div>
    {err && <div className="msg err">{err}</div>}
    <div className={`card drop big ${drag ? 'on' : ''}`} onDragOver={e => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
      onDrop={e => { e.preventDefault(); setDrag(false); add(e.dataTransfer.files); }}>
      <p>Drop invoice files here or</p>
      <label className="btn">Choose files<input type="file" hidden multiple accept=".pdf,.jpg,.jpeg,.png" onChange={e => { if (e.target.files) add(e.target.files); e.target.value = ''; }} /></label>
      <p className="hint">PDF, JPG or PNG. You can pick several invoices; each is read by the portal (e-invoice QR, text, AI for scans), then you check and submit it on its own.</p></div>
    {queue.length > 0 && <div className="card"><div className="sec-title"><h3>Invoices to submit</h3><span className="small">{left} to check · {queue.length - left} submitted</span></div>
      <div className="wrap"><table className="tbl"><thead><tr><th>#</th><th>File</th><th>Status</th><th /></tr></thead>
        <tbody>{queue.map((x, i) => <tr key={x.key}><td>{i + 1}</td><td>{x.file.fileName}</td>
          <td>{x.state === 'SUBMITTED' ? <Pill k="ok">Submitted · {x.ref}</Pill> : <Pill k="warn">{x.file.readingId ? 'Read · to check' : 'To check'}</Pill>}</td>
          <td style={{ whiteSpace: 'nowrap' }}>{x.state === 'TO_CHECK' && <><button className="btn sm" onClick={() => setOpen(x.key)}>Check &amp; submit</button>{' '}
            <button className="btn ghost sm" onClick={() => setQueue(q => q.filter(y => y.key !== x.key))}>Remove</button></>}</td></tr>)}</tbody></table></div>
      {left === 0 && <div className="prow" style={{ marginTop: 8 }}><button className="btn ghost" onClick={done}>Go to My invoices</button></div>}</div>}
    <div className="card"><h3>Type of invoice</h3><p className="small">Non-PO invoices (services, rent, freight, professional fees…) are submitted here: they go to the Dorf Ketal person who used the service, then to Accounts Payable. Invoices against a PO and GRN come with the PO release.</p></div>
    <div className="card"><h3>Credit notes and supplementary invoices</h3><p className="small">Upload them the same way and choose "Credit Note" or "Debit Note" as the type; you then give the original invoice. A credit note reduces what Dorf Ketal owes you; a supplementary invoice (debit note) adds to it.</p></div>
  </>;
}

// ------------------------------------------------------------------ Supplier: My invoices
export function MyInvoices({ go }: { go?: (id: string) => void }) {
  const [rows, setRows] = useState<any[]>([]); const [f, setF] = useState('all'); const [sel, setSel] = useState<number | null>(null);
  const load = useCallback(() => api<any[]>('/api/supplier/invoices').then(setRows).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  if (sel) return <SupplierBill id={sel} back={() => { setSel(null); load(); }} />;
  const FL: Record<string, [string, (r: any) => boolean]> = { all: ['All', () => true], prog: ['In progress', r => ['PENDING_APPROVAL', 'AP_REVIEW', 'POSTING', 'ORACLE_ERROR'].includes(r.status)],
    query: ['Queries to answer', r => r.status === 'QUERY'], done: ['Accepted', r => r.status === 'IN_ORACLE'], rej: ['Rejected / withdrawn', r => ['REJECTED', 'CANCELLED'].includes(r.status)] };
  const list = rows.filter(FL[f][1]);
  return <>
    <div className="head"><div><h1>My invoices</h1><p className="sub">Status, queries and Oracle acceptance of the invoices you submitted.</p></div>
      {go && <button className="btn" onClick={() => go('vupload')}>Submit invoice</button>}</div>
    <div className="vf" role="group" aria-label="Filter">{Object.entries(FL).map(([k, [l, fn]]) => <button key={k} aria-pressed={f === k} onClick={() => setF(k)}>{l} ({rows.filter(fn).length})</button>)}</div>
    <div className="wrap" style={{ marginTop: 12 }}><table className="tbl"><thead><tr><th>Portal ref</th><th>Invoice</th><th>Date</th><th>Billed to</th><th className="num">Amount</th><th>Status</th></tr></thead>
      <tbody>{list.length ? <PagedRows rows={list} render={r => <tr key={r.id} className="click" tabIndex={0} onClick={() => setSel(r.id)} onKeyDown={e => e.key === 'Enter' && setSel(r.id)}>
        <td className="mono">{r.portal_ref}</td><td>{r.doc_type === 'Tax Invoice' ? '' : `${r.doc_type} `}{r.invoice_num}</td><td>{fmtD(r.invoice_date)}</td><td>{r.location_code}</td>
        <td className="num">{inr(r.total)}</td><td><St s={r.status} label={r.statusLabel} />{r.status === 'QUERY' && <span className="small"> · {r.note}</span>}</td></tr>} />
        : <tr><td colSpan={6} className="empty">No invoices.</td></tr>}</tbody></table></div>
  </>;
}

function SupplierBill({ id, back }: { id: number; back: () => void }) {
  const [v, setV] = useState<any>(null); const [editing, setEditing] = useState(false); const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(() => api(`/api/supplier/invoices/${id}`).then(setV).catch(e => setMsg(e.message)), [id]);
  useEffect(() => { load(); }, [load]);
  if (!v) return msg ? <div className="msg err">{msg}</div> : null;
  if (editing) return <><div className="prow"><button className="btn sm ghost" onClick={() => setEditing(false)}>← Back to the invoice</button></div>
    <SubmitInvoice edit={v} done={() => { setEditing(false); load(); }} /></>;
  const withdraw = async () => { try { setV(await api(`/api/supplier/invoices/${id}/withdraw`, {})); } catch (e: any) { setMsg(e.message); } };
  return <>
    <div className="prow"><button className="btn sm ghost" onClick={back}>← My invoices</button><span className="hint">My invoices › {v.invoiceNum}</span></div>
    <BillHead v={v} />
    {msg && <div className="msg err">{msg}</div>}
    <div className="review"><div className="stack">
      {v.status === 'QUERY' && <div className="note warn"><b>Query from Dorf Ketal:</b> {v.note}<div style={{ marginTop: 8 }}><button className="btn" onClick={() => setEditing(true)}>Correct and submit again</button></div></div>}
      {v.status === 'REJECTED' && <div className="note warn"><b>Rejected:</b> {v.note}</div>}
      <LateGstCard v={v} onDone={setV} />
      <LinesCard v={v} />
      <PaymentsCard v={v} />
      <DocsCard v={v} url={`/api/supplier/invoices/${id}/docs`} onAdded={setV} />
      {v.docs?.length > 0 && <Viewer src={`/api/invoices/docs/${v.docs[0].id}`} mime={v.docs[0].mime} name={v.docs[0].file_name} />}
      <HistoryCard rows={v.history.map((h: any) => ({ ...h, action: HIST[h.action] ?? h.action }))} /></div>
      <aside className="rail"><div className="card"><div className="small hint">STATUS</div><div style={{ fontSize: 24, fontWeight: 700 }}>{inr(v.total)}</div>
        <dl className="kv" style={{ marginTop: 8 }}><div><dt>Status</dt><dd><St s={v.status} label={v.status === 'IN_ORACLE' ? 'Accepted by Dorf Ketal' : v.statusLabel} /></dd></div>
          <div><dt>Approver</dt><dd>{v.requester ?? '—'}</dd></div><div><dt>Portal reference</dt><dd className="mono">{v.ref}</dd></div></dl>
        {['PENDING_APPROVAL', 'QUERY'].includes(v.status) && <button className="btn ghost danger wide" onClick={withdraw}>Withdraw invoice</button>}</div></aside></div>
  </>;
}

// ------------------------------------------------------------------ shared review parts
function BillHead({ v }: { v: any }) {
  const fact = (k: string, val: React.ReactNode, sub?: React.ReactNode) => <div><dt>{k}</dt><dd>{val}</dd>{sub && <div className="hint small">{sub}</div>}</div>;
  return <div className="card" style={{ marginTop: 10 }}>
    <div className="prow between"><h1 style={{ margin: 0 }}>{v.docType === 'Tax Invoice' ? 'Bill' : v.docType} #{v.invoiceNum} <St s={v.status} label={v.statusLabel} /></h1><Flow s={v.status} /></div>
    <dl className="kv kv2" style={{ marginTop: 10 }}>
      {fact('Vendor', v.supplier, <>{v.supplierNumber} · <span className="mono">{v.supGstin ?? 'no GSTIN'}</span></>)}
      {fact('Bill to', `${v.ou ?? `OU ${v.orgId}`}${v.location ? ` · ${v.location}` : ''}`, <span className="mono">{v.dkGstin}</span>)}
      {fact('Invoice date', fmtD(v.invoiceDate), v.reverseCharge ? 'Reverse charge' : undefined)}
      {fact('Approver', v.requester ?? '—', `Portal ref ${v.ref}`)}
      {fact('Amount', inr(v.total), v.gst ? 'incl. GST' : 'no GST')}</dl><BillFacts v={v} /></div>;
}
/** v42: the references on a line, as one short text (DK sales document, import reference, LR, employee, period). */
export function lineRefs(l: any): string {
  const IMP: Record<string, string> = { BL: 'BL', AWB: 'AWB', BOE: 'Bill of Entry', CONSIGNMENT: 'Import consignment', JOB: 'Job', CONTAINER: 'Container' };
  return [l.salesDocNo && `DK sales doc ${l.salesDocNo}`, l.importRef && `${IMP[l.importRefType] ?? 'Import ref'} ${l.importRef}`, l.lrNo && `LR ${l.lrNo}`,
    l.vehicleNo && `Vehicle ${l.vehicleNo}`, l.ewayBill && `E-way ${l.ewayBill}`, l.employeeCode && `Employee ${l.employeeCode}`, !l.employeeCode && l.travellerName && `Traveller ${l.travellerName}`,
    l.period && `Period ${l.period}`, l.reimbursement && 'Pass-through'].filter(Boolean).join(' · ');
}
function LinesCard({ v }: { v: any }) {
  return <div className="card"><h3>Lines</h3><div className="wrap"><table className="tbl"><thead><tr><th>#</th><th>Description</th><th>HSN / SAC</th><th className="num">Qty</th><th className="num">Rate</th><th className="num">Taxable</th><th>GST</th><th className="num">GST amt</th></tr></thead>
    <tbody>{v.lines.map((l: any) => <tr key={l.lineNo}><td>{l.lineNo}</td><td>{l.description}{lineRefs(l) && <div className="hint small">{lineRefs(l)}</div>}</td><td className="mono">{l.hsnSac}</td><td className="num">{l.qty} {l.uom}</td><td className="num">{inr(l.rate)}</td>
      <td className="num">{inr(l.taxable)}</td><td>{l.gstType === 'NONE' ? 'None' : `${l.gstType} ${l.gstRate}%`}</td><td className="num">{inr(l.gstAmount)}</td></tr>)}</tbody>
    <tfoot><tr><td colSpan={5}>Total{v.roundOff ? ` (round off ${inr(v.roundOff)})` : ''}</td><td className="num">{inr(v.taxable)}</td><td /><td className="num">{inr(v.gst)}</td></tr></tfoot></table></div>
    {v.description && <p className="hint" style={{ marginTop: 8 }}>{v.description}</p>}
    {(v.poNumber || v.dkInternalRef || v.ewayBill || v.isImport) && <dl className="kv kv2" style={{ marginTop: 8 }}>
      {v.poNumber && <div><dt>PO number</dt><dd className="mono">{v.poNumber}</dd></div>}
      {v.dkInternalRef && <div><dt>Dorf Ketal reference (stamp)</dt><dd className="mono">{v.dkInternalRef}</dd></div>}
      {v.ewayBill && <div><dt>E-way bill</dt><dd className="mono">{v.ewayBill}</dd></div>}
      {v.isImport && <div><dt>Import</dt><dd>{v.supplierCountry ?? ''} · {v.currency}</dd></div>}</dl>}</div>;
}

// ------------------------------------------------------------------ Dorf Ketal: lists
export function BillById({ id, me, back }: { id: number; me: Me; back: () => void }) {
  return <BillReview id={id} me={me} mode={has(me, 'AP_FINANCE', 'CFO') ? 'finance' : 'approver'} back={back} />;
}
const KINDS = [{ value: 'NONPO', label: 'Non-PO invoice' }, { value: 'RECURRING', label: 'Recurring bill' }, { value: 'LD', label: 'LD debit memo' }, { value: 'ADVANCE', label: 'Advance' }];
export function Bills({ me, scope, kind, title, msme }: { me: Me; scope: 'ap' | 'all' | 'approvals' | 'approved'; kind?: string; title?: [string, string]; msme?: boolean }) {
  const [rows, setRows] = useState<any[]>([]); const [sel, setSel] = useState<number | null>(null);
  // first card (server): status, dates, invoice or vendor; second card (on the loaded list): as in the prototype Bills page
  const fy = (() => { const t = new Date(); const y = t.getMonth() < 3 ? t.getFullYear() - 1 : t.getFullYear(); return `${y}-04-01`; })();
  const [F, setF] = useState({ status: '', q: '', from: scope === 'all' && !kind ? fy : '', to: '', kind: kind ?? '', msme: msme ? 'due' : '' });
  const [qText, setQText] = useState('');
  const [G, setG] = useState({ ref: '', location: '', org: '', vendor: '', type: '', expense: '', matching: '', approver: '', due: '' });
  const load = useCallback(() => api<any[]>(`/api/invoices?scope=${scope}&status=${F.status}&q=${encodeURIComponent(F.q)}&from=${F.from}&to=${F.to}&kind=${F.kind}&msme=${F.msme}`).then(setRows).catch(() => {}), [scope, F]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);
  useEffect(() => { setSel(null); }, [scope]);
  if (sel) return <BillReview id={sel} me={me} mode={scope === 'approvals' || scope === 'approved' ? 'approver' : 'finance'} back={() => { setSel(null); load(); }} />;
  const T = { ap: ['AP review queue', 'Non-PO invoices arrive here after their approver. Check the coding and send them to Oracle through the Payables and India Localization interfaces.'],
    all: ['Bills', 'Every supplier invoice from the portal, with matching and approval status. Click a bill to open its details, checks and Oracle status.'],
    approvals: ['My approvals', 'Non-PO invoices where the supplier named you as the Dorf Ketal person who used the service.'],
    approved: ['Approved by me', 'Invoices you approved.'] }[scope];
  const H = title ?? T;
  const uniq = (f: (r: any) => any) => [...new Set(rows.map(f).filter(Boolean))].sort() as string[];
  const today = new Date().toISOString().slice(0, 10); const week = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
  const typeOf = (r: any) => r.kind && r.kind !== 'NONPO' ? (KINDS.find(k => k.value === r.kind)?.label ?? r.kind) : r.doc_type;
  const list = rows.filter(r => (!G.ref || `${r.portal_ref} ${r.invoice_num}`.toLowerCase().includes(G.ref.toLowerCase()))
    && (!G.location || r.dashboard_location === G.location) && (!G.org || String(r.org_id) === G.org)
    && (!G.vendor || `${r.supplier} ${r.supplier_number}`.toLowerCase().includes(G.vendor.toLowerCase()))
    && (!G.type || typeOf(r) === G.type) && (!G.expense || r.expense_type === G.expense) && (!G.matching || r.matching === G.matching)
    && (!G.approver || r.current_approver === G.approver)
    && (!G.due || (G.due === 'overdue' ? r.due_date && r.due_date.slice(0, 10) < today && r.payment_status_flag !== 'Y'
      : G.due === 'week' ? r.due_date && r.due_date.slice(0, 10) >= today && r.due_date.slice(0, 10) <= week && r.payment_status_flag !== 'Y'
      : G.due === 'msme' ? r.msme && r.payment_status_flag !== 'Y' : true)));
  const opt = (xs: string[]) => xs.map(x => ({ value: x, label: x }));
  const MATCH: Record<string, [string, string]> = { MATCHED: ['ok', 'MATCHED'], EXCEPTION: ['bad', 'EXCEPTION'], NO_PO: ['', 'NO PO'], PO: ['info', 'PO'] };
  return <>
    {H[0] && <div className="head"><div><h1>{H[0]}</h1><p className="sub">{H[1]}</p></div></div>}
    {scope === 'all' && <>
      <div className="card filters" style={{ marginBottom: 10 }}>
        <div className="fld"><label>Bill status</label><Select placeholder="All status" value={F.status} onChange={v => setF({ ...F, status: v })}
          options={['PENDING_APPROVAL', 'QUERY', 'SUPPLIER_CONFIRM', 'AP_REVIEW', 'POSTING', 'ORACLE_ERROR', 'IN_ORACLE', 'REJECTED', 'CANCELLED'].map(s => ({ value: s, label: s.replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase()) }))} /></div>
        <div className="fld"><label>Start date</label><input type="date" value={F.from} onChange={e => setF({ ...F, from: e.target.value })} /></div>
        <div className="fld"><label>End date</label><input type="date" value={F.to} onChange={e => setF({ ...F, to: e.target.value })} /></div>
        <div className="fld wide"><label>Invoice or vendor</label><input placeholder="Type and press Enter" value={qText} onChange={e => setQText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') setF({ ...F, q: qText }); }} onBlur={() => qText !== F.q && setF({ ...F, q: qText })} /></div></div>
      <div className="card filters">
        <div className="fld"><label>Portal ref / invoice no.</label><input placeholder="e.g. B0000012" value={G.ref} onChange={e => setG({ ...G, ref: e.target.value })} /></div>
        <div className="fld"><label>Location</label><Select placeholder="All" value={G.location} onChange={v => setG({ ...G, location: v })} options={opt(uniq(r => r.dashboard_location))} /></div>
        <div className="fld"><label>OU</label><Select placeholder="All" value={G.org} onChange={v => setG({ ...G, org: v })} options={opt(uniq(r => String(r.org_id)))} /></div>
        <div className="fld"><label>Vendor name or number</label><input placeholder="e.g. Wowtruck or 29934" value={G.vendor} onChange={e => setG({ ...G, vendor: e.target.value })} /></div>
        {!kind && <div className="fld"><label>Type</label><Select placeholder="All" value={G.type} onChange={v => setG({ ...G, type: v })} options={opt(uniq(typeOf))} /></div>}
        <div className="fld"><label>Expense type</label><Select placeholder="All" value={G.expense} onChange={v => setG({ ...G, expense: v })} options={opt(uniq(r => r.expense_type))} /></div>
        <div className="fld"><label>Matching</label><Select placeholder="All" value={G.matching} onChange={v => setG({ ...G, matching: v })} options={Object.entries(MATCH).map(([k, [, l]]) => ({ value: k, label: l }))} /></div>
        <div className="fld"><label>Approver</label><Select placeholder="All" value={G.approver} onChange={v => setG({ ...G, approver: v })} options={opt(uniq(r => r.current_approver))} /></div>
        <div className="fld"><label>Due</label><Select placeholder="All" value={G.due} onChange={v => setG({ ...G, due: v })}
          options={[{ value: 'overdue', label: 'Overdue' }, { value: 'week', label: 'Due in 7 days' }, { value: 'msme', label: 'MSME not yet paid (45 days)' }]} /></div></div></>}
    <div className="wrap" style={{ marginTop: 10 }}><table className="tbl"><thead><tr><th>Invoice no.</th><th>Vendor</th><th>Reference</th><th>Invoice date</th><th>Due date</th><th className="num">Amount</th><th>Currency</th><th>Bill status</th><th>Matching status</th><th>Approval status</th></tr></thead>
      <tbody>{list.length ? <PagedRows rows={list} render={r => <tr key={r.id} className="click" tabIndex={0} onClick={() => setSel(r.id)} onKeyDown={e => e.key === 'Enter' && setSel(r.id)}>
        <td><span className="mono link">{r.invoice_num}</span>{r.kind && r.kind !== 'NONPO' ? <div className="small">{typeOf(r)}</div> : r.doc_type !== 'Tax Invoice' ? <div className="small">{r.doc_type}</div> : null}<div className="small mono">{r.portal_ref}</div></td>
        <td>{r.supplier}<div className="small">{r.dashboard_location ?? r.location_code ?? ''}</div></td>
        <td className="mono small">{r.po_number ?? r.agreement_no ?? 'N/A'}</td><td>{fmtD(r.invoice_date)}</td>
        <td>{r.due_date ? fmtD(r.due_date) : '—'}{r.msme_due && <div><MsmeDue d={r.msme_due} /></div>}</td>
        <td className="num">{inr(r.total)}</td><td>INR</td><td><St s={r.status} label={r.statusLabel} /></td>
        <td><Pill k={MATCH[r.matching]?.[0]}>{MATCH[r.matching]?.[1]}</Pill><div className="small mono">{r.agreement_no ?? (r.matching === 'NO_PO' ? 'No PO linked' : '')}</div>
          {r.warnings > 0 && <div className="small">{r.warnings} warning(s)</div>}</td>
        <td>{r.approval ? <b className="small">{r.approval}</b> : '—'}{r.current_approver && r.status === 'PENDING_APPROVAL' && <div className="small">{r.current_approver}</div>}
          {r.approval === 'IN_PROGRESS' && <div><Pill k="ok">Routed</Pill></div>}</td></tr>} />
        : <tr><td colSpan={10} className="empty">{scope === 'approvals' ? 'Nothing waiting for you.' : 'No bills.'}</td></tr>}</tbody></table></div>
    <p className="small" style={{ marginTop: 6 }}>Showing {list.length} of {rows.length} bills.</p>
  </>;
}

// ------------------------------------------------------------------ Dorf Ketal: review page
const TABS: [string, string][] = [['det', 'Details'], ['doc', 'Invoice PDF'], ['chk', 'Checks'], ['acct', 'Accounting & tax'], ['hist', 'History']];
const SEGS = ['gl_company', 'gl_account', 'gl_product', 'gl_client', 'gl_cost_centre', 'gl_location', 'gl_intercompany', 'gl_future1', 'gl_future2'];
const SEGN = ['Company', 'Account', 'Product', 'Client', 'Cost centre', 'Location', 'Intercompany', 'Future 1', 'Future 2'];

function BillReview({ id, me, mode, back }: { id: number; me: Me; mode: 'finance' | 'approver'; back: () => void }) {
  const [v, setV] = useState<any>(null); const [t, setT] = useState('det'); const [note, setNote] = useState('');
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const [coding, setCoding] = useState<any>(null); const [pick, setPick] = useState('');
  const load = useCallback(() => api(`/api/invoices/${id}`).then(x => { setV(x); setCoding({ vendorSiteId: x.vendorSiteId ?? (x.kind === 'ADVANCE' ? null : x.oracleSites?.[0]?.vendorSiteId ?? null),   // advance: AP picks the site, i.e. the TDS
    glDate: x.glDate?.slice(0, 10) ?? '',
    lines: x.lines.map((l: any) => {
      const prop = (x.lineProposals ?? []).find((p: any) => p.lineNo === l.lineNo);
      const saved = (x.savedParts ?? []).filter((p: any) => p.lineNo === l.lineNo);
      const parts = saved.length ? saved : !l.glAccount && prop?.parts?.length > 1 ? prop.parts : [];
      return { lineNo: l.lineNo, seg: (l.glAccount ?? prop?.parts?.[0]?.account ?? x.glProposal.join('.')).split('.'), blocked: !!l.blocked, taxRates: l.taxRates ?? [],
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
  const canCode = ap && !['POSTING', 'IN_ORACLE', 'REJECTED', 'CANCELLED'].includes(v.status);
  const act = async (path: string, body: object = {}, ok = '') => {
    setBusy(true); setMsg(null);
    try { const r = await api(`/api/invoices/${id}/${path}`, body); setV(r); setNote(''); setMsg({ t: 'ok', s: ok || `Done: ${r.statusLabel}` }); await load(); }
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

  let body: React.ReactNode = null;
  if (t === 'det') body = <><ChainCard v={v} me={me} canReassign={mode === 'finance' && has(me, 'AP_FINANCE') && v.status === 'PENDING_APPROVAL' && v.kind !== 'LD'} onDone={load} /><LinesCard v={v} />
    <PaymentsCard v={v} /><QueriesCard v={v} me={me} onDone={() => load()} />{mode === 'finance' && <LdOnBill v={v} me={me} onDone={() => load()} />}
    {v.irn && <div className="card"><h3>E-invoice</h3><p className="mono small">{v.irn}</p><p className="hint">QR signature check and GSTR-2B hold follow with the EY integration (Decision Log 2.83).</p></div>}</>;
  else if (t === 'doc') body = <><DocsCard v={v} url={`/api/invoices/${id}/docs`} onAdded={() => load()} required={v.requiredDocs} />
    {v.docs?.length ? <Viewer src={`/api/invoices/docs/${v.docs[0].id}`} mime={v.docs[0].mime} name={v.docs[0].file_name} /> : <div className="card empty">No invoice copy (raised by Dorf Ketal).</div>}</>;
  else if (t === 'chk') body = <div className="card"><div className="sec-title"><h3>Checks at submission</h3><Pill k={pillKind(worst(cs))}>{cs.filter(c => c.result === 'WARN').length} warning(s)</Pill></div><CheckTable checks={cs} /></div>;
  else if (t === 'hist') body = <HistoryCard rows={v.history.map((h: any) => ({ ...h, action: (HIST[h.action] ?? h.action) + (h.note ? `: ${h.note}` : '') }))} />;
  else if (t === 'acct') body = <>
    <div className="card"><h3>Oracle coding</h3><p className="hint">Non-PO invoice. Oracle site carries the TDS section (applied at validation from the site default, D15 1A). GL account: company from the OU; {v.matrix ? <>the rest from the approval matrix row <b>{v.matrix.expenseType}</b> (account {v.matrix.account}{v.matrix.byProduct ? '; product by product sold: set it' : ''})</> : 'no matrix row: location from the Dorf Ketal GSTIN, the rest from the approver\'s employee master; pick the natural account'}.</p>
      <div className="form" style={{ marginTop: 10 }}>
        <Field label="Oracle supplier site" req hint={v.kind === 'ADVANCE' ? 'Advance: pick the site whose TDS section applies (AP Finance decides the TDS, 13-Nov)' : undefined}><Select value={coding.vendorSiteId ? String(coding.vendorSiteId) : ''} disabled={!canCode} onChange={x => setCoding({ ...coding, vendorSiteId: x ? Number(x) : null })}
          options={v.oracleSites.map((s: any) => ({ value: String(s.vendorSiteId), label: `${s.siteCode} · ${s.tds}` }))} /></Field>
        <Field label="GL date" hint="Blank = the day it is sent. Must be in an open AP period."><input type="date" value={coding.glDate} disabled={!canCode} onChange={e => setCoding({ ...coding, glDate: e.target.value })} /></Field>
        <Field label="Oracle organisation / location"><input readOnly className="ro" value={`${v.invOrg} / ${v.oracleLocation} · ${v.location}`} /></Field>
        <Field label="GST route"><input readOnly className="ro" value={v.reverseCharge ? 'Reverse charge: self-assessed GST (Dorf Ketal pays)' : v.lines.every((l: any) => l.gstType === 'NONE') ? 'No GST on this document'
          : `${v.interState ? 'Inter-state / SEZ: IGST' : 'Intra-state: CGST + SGST'}${v.lines.every((l: any) => Number(l.gstRate) === 0) ? ' at 0%' : ''}`} /></Field>
      </div></div>
    <TdsCard v={v} vendorSiteId={coding.vendorSiteId} siteTds={v.oracleSites.find((s: any) => s.vendorSiteId === coding.vendorSiteId)?.tds} />
    {coding.lines.map((l: any, n: number) => { const line = v.lines[n]; return <div className="card" key={l.lineNo}>
      <div className="sec-title"><h3>Line {l.lineNo}: {line.description}</h3><span>{inr(line.taxable)} · {line.gstType === 'NONE' ? 'no GST' : `${line.gstType} ${line.gstRate}% = ${inr(line.gstAmount)}`}</span></div>
      {lineRefs(line) && <p className="hint small">{lineRefs(line)}</p>}
      {line.acctStatus && <p className="small" style={{ margin: '4px 0' }}>{({ FINAL: <Pill k="ok">Finalised by AP</Pill>, PROPOSED: <Pill k="warn">Proposed by the portal – check and save to finalise</Pill>, PENDING: <Pill k="bad">Accounting pending</Pill> } as any)[line.acctStatus]}
        {line.acctNote && line.acctStatus !== 'FINAL' && <span className="hint"> {line.acctNote}</span>}</p>}
      <AccountBasis prop={(v.lineProposals ?? []).find((p: any) => p.lineNo === l.lineNo)} />
      {l.parts.length > 1 ? <SplitEditor parts={l.parts} total={line.taxable} can={canCode} onChange={parts => setLine(n, { parts, seg: String(parts[0]?.account ?? '').split('.') })} />
      : <div className="form" style={{ gridTemplateColumns: 'repeat(3, minmax(0,1fr))' }}>{SEGS.map((s, k) => <Field key={s} label={SEGN[k]} req={k === 1}>
        <SegPick set={s} value={l.seg[k]} disabled={!canCode || k === 0} onPick={x => setLine(n, { seg: l.seg.map((y: string, j: number) => j === k ? (x ?? '') : y) })} /></Field>)}</div>}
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
      {v.oracleLog.map((x: any, i: number) => <div key={i}>{new Date(x.at).toLocaleString('en-IN')} · {x.step} · {x.status} · {x.message}{x.requestId ? ` (request ${x.requestId})` : ''}</div>)}</div></div>}</>;
  const crumb = mode === 'approver' ? 'My approvals' : 'Bills';
  return <>
    <div className="prow"><button className="btn sm ghost" onClick={back}>← {crumb}</button><span className="hint">{crumb} › Review bill</span></div>
    <BillHead v={v} />
    {msg && !(['IN_ORACLE', 'PAID', 'PART_PAID'].includes(v.status) && msg.s.startsWith('Sent to Oracle')) && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="steps" role="tablist" style={{ marginTop: 12 }}>{TABS.filter(([k]) => k !== 'acct' || mode === 'finance').map(([k, l]) => <button key={k} aria-current={t === k ? 'step' : undefined} onClick={() => setT(k)}>
      {l}{k === 'chk' && cs.some(c => c.result !== 'PASS') ? ` (${cs.filter(c => c.result !== 'PASS').length})` : ''}</button>)}</div>
    <div className="review"><div className="stack">{body}</div>
      <aside className="rail"><div className="card"><div className="small hint">DECISION</div><div style={{ fontSize: 24, fontWeight: 700 }}>{inr(v.total)}</div>
        <dl className="kv" style={{ marginTop: 8 }}><div><dt>Status</dt><dd><St s={v.status} label={v.statusLabel} /></dd></div>
          {v.oracleInvoiceId && <div><dt>Voucher number</dt><dd className="mono" title={`Oracle invoice id ${v.oracleInvoiceId}`}>{v.voucher ?? 'read from Oracle tonight'}</dd></div>}
          {v.oracleInvoiceId && <div><dt>GL date</dt><dd>{v.oracleGlDate ? fmtD(v.oracleGlDate) : '—'}</dd></div>}
          {v.oracleStatus && <div><dt>Validation</dt><dd>{v.oracleStatus}</dd></div>}
          {v.oracleHolds?.length > 0 && <div><dt>Holds</dt><dd>{v.oracleHolds.map((h: any) => h.hold).join(', ')}</dd></div>}</dl>
        {canApprove && <>
          {v.matrixOptions?.length > 0 && !v.matrix && <Field label="Type of expense (approval matrix)" req hint="Several rows match this supplier; pick the one this invoice is for. It sets the next approvers and the GL coding.">
            <Select value={pick} onChange={setPick} options={v.matrixOptions.map((o: any) => ({ value: String(o.id), label: o.label }))} /></Field>}
          <Field label={v.createdById ? 'Note (needed for a rejection)' : 'Note to the supplier (needed for a query or rejection)'}><textarea rows={3} value={note} onChange={e => setNote(e.target.value)} /></Field>
          <button className="btn wide" disabled={busy} onClick={() => act('approve', { note: note || undefined, matrixId: pick ? Number(pick) : undefined }, 'Approved')}>✓ Approve</button>
          {!v.createdById && <button className="btn ghost wide" disabled={busy} onClick={() => note.trim() ? act('query', { note }) : setMsg({ t: 'err', s: 'Write the query first' })}>Query to supplier</button>}
          <button className="btn danger ghost wide" disabled={busy} onClick={() => note.trim() ? act('reject', { note }) : setMsg({ t: 'err', s: 'Write the reason first' })}>Reject</button></>}
        {canCode && <>
          {v.status === 'AP_REVIEW' && <button className="btn wide" disabled={busy || v.chain?.some((c: any) => c.status === 'APPROVED' && c.userId === me.id)} onClick={async () => { if (await saveCoding()) act('send', {}, 'Sent to Oracle: the import and validation run now; this page shows the result.'); }}>Send to Oracle</button>}
          {v.status === 'ORACLE_ERROR' && <button className="btn wide" disabled={busy} onClick={async () => { if (await saveCoding()) act('retry', {}, 'Retry started'); }}>Save and retry</button>}
          <button className="btn ghost wide" disabled={busy} onClick={saveCoding}>Save accounting</button>
          {v.chain?.some((c: any) => c.status === 'APPROVED' && c.userId === me.id) && <p className="small" style={{ color: 'var(--fail)' }}>You approved this invoice: another AP Finance user sends it to Oracle.</p>}
          <Field label="Note to the supplier"><textarea rows={2} value={note} onChange={e => setNote(e.target.value)} /></Field>
          <button className="btn ghost wide" disabled={busy || !note.trim()} onClick={() => act('query', { note })}>Query to supplier</button>
          <button className="btn danger ghost wide" disabled={busy || !note.trim()} onClick={() => act('reject', { note })}>Reject</button></>}
        {v.status === 'POSTING' && <button className="btn ghost wide" onClick={load}>Refresh</button>}
      </div></aside></div>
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
function SegPick({ set, value, disabled, onPick }: { set: string; value: string; disabled?: boolean; onPick: (v: string | null) => void }) {
  const [items, setItems] = useState<{ value: string; label: string }[]>([]);
  useEffect(() => { loadLov(set).then(r => setItems(r.map(x => ({ value: x.code, label: x.code === x.meaning ? x.code : `${x.code} – ${x.meaning}` })))).catch(() => {}); }, [set]);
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
  const left = Math.ceil((new Date(d).getTime() - Date.now()) / 86_400_000);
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
    <div className="card"><input placeholder="Search: reference, supplier, invoice number" value={q} onChange={e => setQ(e.target.value)} style={{ width: '100%' }} />
      <div className="wrap" style={{ marginTop: 8 }}><table className="tbl compact"><thead><tr><th>Reference</th><th>Supplier</th><th>Invoice</th><th>Stage</th><th className="num">Taxable</th><th>Lines</th><th>Submitted</th></tr></thead>
        <tbody>{list.length ? <PagedRows rows={list} render={r => <tr key={r.id} className="click" tabIndex={0} onClick={() => open(r.id)} onKeyDown={e => e.key === 'Enter' && open(r.id)}>
          <td className="mono small">{r.ref}</td><td className="small">{r.supplier}</td><td className="small mono">{r.invoiceNum}<div className="hint">{fmtD(r.invoiceDate)}</div></td>
          <td className="small">{r.statusLabel}</td><td className="num small">{inr(r.taxable)}</td>
          <td className="small">{r.pending > 0 && <Pill k="bad">{r.pending} pending</Pill>} {r.proposed > 0 && <Pill k="warn">{r.proposed} proposed</Pill>} <span className="hint">of {r.lines}</span></td>
          <td className="small">{fmtD(r.submittedAt)}</td></tr>} /> : <tr><td colSpan={7} className="empty">Nothing pending: every bill's accounting is finalised.</td></tr>}</tbody></table></div></div>
  </>;
}
