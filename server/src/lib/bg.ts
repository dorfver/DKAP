// v48g bank guarantees against a PO (tracker rows 14 / 15; design note claude/DK_AP_Bank_Guarantee_Design.md, Decision Log 4.61 - 4.63,
// 5.99zzf - 5.99zzi). AP records every guarantee (register in the layout of the AP team's tracker); no advance on a PO without its ABG
// recorded as received; PBG not received -> its amount held upfront on the PO's bills by AP in the Workbench (like the GSTR-2B hold);
// BG expired with a PO balance -> bills still booked, payment on hold until the extension; release / invocation by buyer + AP Manager;
// return letter DKCL/RTN/BGnnn and courier POD. Oracle is only read (PO and its Note to Vendor).
import ExcelJS from 'exceljs';
import type { Q } from '../db.js';
import { audit } from './audit.js';
import { sendMail } from './mail.js';
import { REGARDS, apContact, dear, dmy, money } from './mailText.js';
import type { OracleSource } from './oracle.js';
import { ouName } from './ou.js';
import { roleUsers } from './work.js';

export type BgCfg = { reminderDays: number; pbgDefaultPct: number; abgForAdvanceFrom: string | null; holdFrom: string | null; letterPrefix: string; letterNext: number | null; supplierReminder: boolean };
export async function bgCfg(db: Q): Promise<BgCfg> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='bg_control'`)).rows[0]?.value ?? {};
  return { reminderDays: 15, pbgDefaultPct: 10, abgForAdvanceFrom: null, holdFrom: null, letterPrefix: 'DKCL/RTN/BG', letterNext: null, supplierReminder: true, ...v };
}
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const ds = (d: any) => d == null ? null : d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);

/** PO header from Oracle (portal copy): supplier, buyer, Note to Vendor and basic value (quantity x price, without GST). */
export async function poInfo(ora: OracleSource, orgId: number, poNumber: string) {
  const h = (await ora.select(`SELECT po_header_id, org_id, po_number, vendor_id, vendor_name, agent_id, buyer_name, authorization_status FROM apps.xxdk_ap_portal_po_hdr_v WHERE org_id = :o AND po_number = :p`, { o: orgId, p: poNumber }))[0];
  if (!h) return null;
  const lines = await ora.select(`SELECT po_note_to_vendor, currency_code, quantity, quantity_cancelled, price_override FROM apps.xxdk_ap_portal_po_v WHERE org_id = :o AND po_header_id = :h`, { o: orgId, h: h.po_header_id });
  const basic = lines.reduce((s, l) => s + (Number(l.quantity ?? 0) - Number(l.quantity_cancelled ?? 0)) * Number(l.price_override ?? 0), 0);
  return { poHeaderId: Number(h.po_header_id), vendorId: Number(h.vendor_id), vendorName: String(h.vendor_name ?? ''), buyer: h.buyer_name ?? null, status: h.authorization_status ?? null,
    noteToVendor: lines[0]?.po_note_to_vendor ?? null, currency: lines[0]?.currency_code ?? 'INR', basic: Math.round(basic * 100) / 100,
    mentions: /\b(PBG|ABG|bank\s+guarantee|performance\s+guarantee|advance\s+guarantee)\b/i.test(String(lines[0]?.po_note_to_vendor ?? '')) };
}

export type BgInput = { kind: 'PBG' | 'ABG'; orgId: number; plant?: string | null; supplierName: string; supplierNumber?: string | null; vendorId?: number | null; poNumber: string; bgNumber: string;
  bankName?: string | null; bankBranch?: string | null; amount: number; currency?: string; issueDate?: string | null; expiryDate: string; claimDate?: string | null; electronic?: boolean;
  receivedFrom?: string | null; receivedDate?: string | null; handoverTo?: string | null; handoverDate?: string | null; bankConfirmedBy?: string | null; bankConfirmedAt?: string | null; remarks?: string | null };
/** Problems stop the entry; warnings are shown (design §2: expiry before the received date = warning). */
export function checkBg(b: Partial<BgInput>): { problems: string[]; warnings: string[] } {
  const problems: string[] = []; const warnings: string[] = [];
  if (!b.kind || !['PBG', 'ABG'].includes(b.kind)) problems.push('Kind PBG or ABG');
  if (!b.poNumber) problems.push('PO number'); if (!b.bgNumber) problems.push('BG number');
  if (!(Number(b.amount) > 0)) problems.push('BG amount above zero');
  if (!b.expiryDate || !/^\d{4}-\d{2}-\d{2}$/.test(b.expiryDate)) problems.push('Expiry (validity) date');
  if (b.issueDate && b.expiryDate && b.issueDate > b.expiryDate) problems.push('The issue date is after the expiry date');
  if (b.claimDate && b.expiryDate && b.claimDate < b.expiryDate) warnings.push('The claim date is before the expiry date');
  if (b.receivedDate && b.expiryDate && b.expiryDate < b.receivedDate) warnings.push('The expiry date is before the received date (tracker column "BG Issue Dt / Validity" holds issue dates – check it)');
  if (b.handoverDate && b.receivedDate && b.handoverDate < b.receivedDate) warnings.push('Handed to AP before it was received at the plant');
  if (!b.receivedDate) warnings.push('No received date: the guarantee does not count as received (ABG for advances, PBG retention)');
  return { problems, warnings };
}

/** ABG rule for advances (design §3): from bg_control.abgForAdvanceFrom, a PO advance needs its ABG recorded as received, unless AP marked the PO "ABG not required". */
export async function abgMissing(db: Q, orgId: number, poNumber: string | null | undefined): Promise<string | null> {
  const cfg = await bgCfg(db);
  if (!cfg.abgForAdvanceFrom || today() < cfg.abgForAdvanceFrom || !poNumber) return null;
  const req = (await db.query(`SELECT abg_required FROM bg_requirement WHERE org_id=$1 AND po_number=$2`, [orgId, poNumber])).rows[0];
  if (req && req.abg_required === false) return null;
  const ok = (await db.query(`SELECT 1 FROM bank_guarantee WHERE kind='ABG' AND org_id=$1 AND po_number=$2 AND status='ACTIVE' AND received_date IS NOT NULL AND expiry_date >= CURRENT_DATE`, [orgId, poNumber])).rowCount;
  return ok ? null : `No advance before the original ABG of PO ${poNumber} is recorded as received by AP (Bank guarantees). If this PO needs no ABG, AP marks it on the PO's guarantee requirement.`;
}

/** PBG still to be held on the PO: required amount less what is already held / to hold on other bills; 0 once a PBG is received. */
export async function pbgToHold(db: Q, orgId: number, poNumber: string, exceptInvoice?: number): Promise<number> {
  const req = (await db.query(`SELECT * FROM bg_requirement WHERE org_id=$1 AND po_number=$2 AND pbg_required`, [orgId, poNumber])).rows[0];
  if (!req) return 0;
  if ((await db.query(`SELECT 1 FROM bank_guarantee WHERE kind='PBG' AND org_id=$1 AND po_number=$2 AND status='ACTIVE' AND received_date IS NOT NULL`, [orgId, poNumber])).rowCount) return 0;
  const held = Number((await db.query(`SELECT COALESCE(sum(amount),0) AS s FROM bg_hold WHERE kind='PBG_RETENTION' AND org_id=$1 AND po_number=$2 AND state IN ('TO_HOLD','HELD') AND ($3::bigint IS NULL OR invoice_id<>$3)`, [orgId, poNumber, exceptInvoice ?? null])).rows[0].s);
  return Math.max(0, Math.round((Number(req.pbg_amount ?? 0) - held) * 100) / 100);
}

/** Daily: reminders 15 days before expiry, expiry, PBG retention and expired-BG payment holds (design §4 / §5). */
export async function bgTick(db: Q, now = new Date()): Promise<{ reminders: number; expired: number; holds: number; releases: number }> {
  const cfg = await bgCfg(db); const out = { reminders: 0, expired: 0, holds: 0, releases: 0 };
  const t = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  for (const g of (await db.query(`SELECT b.*, c.contact_email FROM bank_guarantee b LEFT JOIN supplier_case c ON c.vendor_id=b.vendor_id AND c.vendor_id IS NOT NULL AND c.status NOT IN ('REJECTED','CANCELLED')
                                   WHERE b.status='ACTIVE' AND b.expiry_date <= $1::date + $2::int AND b.expiry_date >= $1::date AND NOT EXISTS (SELECT 1 FROM bg_notice n WHERE n.bg_id=b.id AND n.stage='BEFORE')`, [t, cfg.reminderDays])).rows) {
    const contact = await apContact(db, [Number(g.org_id)]);
    const body = (who: string | null) => `${dear(who)}\n\nThe ${g.kind === 'PBG' ? 'performance' : 'advance'} bank guarantee ${g.bg_number} of ${money(g.amount, g.currency)} for PO ${g.po_number} (${ouName(g.org_id)}) expires on ${dmy(ds(g.expiry_date))}. ` +
      `If the PO is not complete, an extension of the guarantee is needed before that date; without it, payments on the PO are held from the expiry date.\n\nFor questions contact ${contact}.\n\n${REGARDS}`;
    for (const u of await roleUsers(db, ['AP_FINANCE'], Number(g.org_id))) await sendMail(db, u.login_id, `Bank guarantee ${g.bg_number} (PO ${g.po_number}) expires ${dmy(ds(g.expiry_date))}`, body(u.full_name));
    if (cfg.supplierReminder && g.contact_email) await sendMail(db, g.contact_email, `Bank guarantee ${g.bg_number} for PO ${g.po_number} expires ${dmy(ds(g.expiry_date))}`, body(g.supplier_name));
    await db.query(`INSERT INTO bg_notice(bg_id, stage) VALUES ($1,'BEFORE') ON CONFLICT DO NOTHING`, [g.id]); out.reminders++;
  }
  for (const g of (await db.query(`UPDATE bank_guarantee SET status='EXPIRED', updated_at=now() WHERE status='ACTIVE' AND expiry_date < $1::date RETURNING id, bg_number, po_number, org_id`, [t])).rows) {
    await db.query(`INSERT INTO bg_notice(bg_id, stage) VALUES ($1,'EXPIRED') ON CONFLICT DO NOTHING`, [g.id]);
    await audit(db, { actorId: null, action: 'BG_EXPIRED', entity: 'bank_guarantee', entityKey: String(g.id), newValue: { bg: g.bg_number, po: g.po_number } }); out.expired++;
  }
  if (cfg.holdFrom && t >= cfg.holdFrom) {
    // bills of a PO in Oracle, not paid: PBG retention while a required PBG is not received; whole bill while a guarantee of the PO expired without extension
    const bills = (await db.query(`SELECT i.id, i.org_id, i.po_number, i.invoice_total, i.invoice_num FROM invoice i
                                     LEFT JOIN ora_invoice oi ON oi.invoice_id=i.oracle_invoice_id
                                    WHERE i.kind='PO' AND i.status='IN_ORACLE' AND i.po_number IS NOT NULL AND i.doc_type <> 'Credit Note' AND COALESCE(oi.payment_status_flag,'N') <> 'Y'
                                      AND i.updated_at >= $1::date`, [cfg.holdFrom])).rows;
    for (const b of bills) {
      const amt = await pbgToHold(db, Number(b.org_id), b.po_number, Number(b.id));
      if (amt > 0 && !(await db.query(`SELECT 1 FROM bg_hold WHERE kind='PBG_RETENTION' AND invoice_id=$1`, [b.id])).rowCount) {
        await db.query(`INSERT INTO bg_hold(kind, invoice_id, org_id, po_number, amount, note) VALUES ('PBG_RETENTION',$1,$2,$3,$4,$5)`,
          [b.id, b.org_id, b.po_number, Math.min(amt, Number(b.invoice_total)), 'PBG not received: hold this part of the bill in the Invoice Workbench (payment-schedule hold, as for GSTR-2B). Sec 43B(h) for MSME – tax team review.']); out.holds++;
      }
      const exp = (await db.query(`SELECT id FROM bank_guarantee WHERE org_id=$1 AND po_number=$2 AND status='EXPIRED' ORDER BY expiry_date DESC LIMIT 1`, [b.org_id, b.po_number])).rows[0];
      if (exp && !(await db.query(`SELECT 1 FROM bg_hold WHERE kind='BG_EXPIRED' AND invoice_id=$1`, [b.id])).rowCount) {
        await db.query(`INSERT INTO bg_hold(kind, invoice_id, org_id, po_number, bg_id, amount, note) VALUES ('BG_EXPIRED',$1,$2,$3,$4,$5,$6)`,
          [b.id, b.org_id, b.po_number, exp.id, Number(b.invoice_total), 'Payment on hold – BG expired: hold the payment in the Invoice Workbench until the extension is recorded; the buyer confirms whether an extension is needed']); out.holds++;
      }
    }
    // releases: PBG received / extension recorded
    out.releases += (await db.query(`UPDATE bg_hold h SET state='TO_RELEASE' WHERE h.kind='PBG_RETENTION' AND h.state='HELD'
                                       AND EXISTS (SELECT 1 FROM bank_guarantee g WHERE g.kind='PBG' AND g.org_id=h.org_id AND g.po_number=h.po_number AND g.status='ACTIVE' AND g.received_date IS NOT NULL)`)).rowCount ?? 0;
    await db.query(`DELETE FROM bg_hold h WHERE h.kind='PBG_RETENTION' AND h.state='TO_HOLD'
                     AND EXISTS (SELECT 1 FROM bank_guarantee g WHERE g.kind='PBG' AND g.org_id=h.org_id AND g.po_number=h.po_number AND g.status='ACTIVE' AND g.received_date IS NOT NULL)`);
    out.releases += (await db.query(`UPDATE bg_hold h SET state=CASE WHEN h.state='HELD' THEN 'TO_RELEASE' ELSE 'RELEASED' END, released_at=CASE WHEN h.state='TO_HOLD' THEN now() END
                                      WHERE h.kind='BG_EXPIRED' AND h.state IN ('TO_HOLD','HELD')
                                        AND NOT EXISTS (SELECT 1 FROM bank_guarantee g WHERE g.org_id=h.org_id AND g.po_number=h.po_number AND g.status='EXPIRED')`)).rowCount ?? 0;
  }
  return out;
}

/** Return letter number: prefix + next number of the AP tracker series (setting bg_control.letterNext, raised by one each time). */
export async function nextLetter(db: Q): Promise<string> {
  const r = (await db.query(`UPDATE setting SET value = jsonb_set(value, '{letterNext}', to_jsonb((value->>'letterNext')::int + 1))
                              WHERE key='bg_control' AND (value->>'letterNext') IS NOT NULL RETURNING value`)).rows[0];
  if (!r) throw new Error('The return letter series is not set: AP Admin sets bg_control.letterNext to the next number of the AP tracker (Masters › Settings)');
  const n = Number(r.value.letterNext) - 1;
  return `${r.value.letterPrefix ?? 'DKCL/RTN/BG'}${String(n).padStart(3, '0')}`;
}

/** The return letter as a printable page (AP prints, signs and sends it with the original by courier). */
export function returnLetter(g: any, unitAddress: string | null): string {
  const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c]);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(g.letter_ref)}</title><style>body{font-family:Arial,sans-serif;max-width:720px;margin:40px auto;font-size:14px;line-height:1.5}
  table{border-collapse:collapse;width:100%}td{border:1px solid #999;padding:6px}.r{text-align:right}@media print{button{display:none}}</style></head><body>
  <button onclick="window.print()">Print</button>
  <p class="r">Ref: <b>${esc(g.letter_ref)}</b><br>Date: ${esc(dmy(ds(g.returned_date) ?? today()))}</p>
  <p>To,<br><b>${esc(g.supplier_name)}</b><br>${esc(g.returned_to ?? '')}<br>${esc(g.returned_address ?? '').replace(/\n/g, '<br>')}${g.returned_mobile ? `<br>Mobile: ${esc(g.returned_mobile)}` : ''}</p>
  <p><b>Sub: Return of ${g.kind === 'PBG' ? 'Performance' : 'Advance'} Bank Guarantee No. ${esc(g.bg_number)}</b></p>
  <p>Dear Sir / Madam,</p>
  <p>We return herewith the original bank guarantee given below against our purchase order, as it is no longer required.</p>
  <table><tr><td>Purchase order</td><td>${esc(g.po_number)}</td></tr><tr><td>Bank guarantee number</td><td>${esc(g.bg_number)}</td></tr><tr><td>Issuing bank</td><td>${esc([g.bank_name, g.bank_branch].filter(Boolean).join(', '))}</td></tr>
  <tr><td>Amount</td><td>${esc(money(g.amount, g.currency))}</td></tr><tr><td>Issue date</td><td>${esc(dmy(ds(g.issue_date)))}</td></tr><tr><td>Expiry date</td><td>${esc(dmy(ds(g.expiry_date)))}</td></tr></table>
  <p>Kindly acknowledge receipt.</p><p>For Dorf Ketal Chemicals India Pvt. Ltd.<br>${esc(ouName(g.org_id))}${unitAddress ? `<br>${esc(unitAddress)}` : ''}</p><br><br><p>Authorised signatory</p></body></html>`;
}

// ------------------------------------------------------------------ Excel template (layout of the AP tracker) and upload
export const TEMPLATE_COLS = ['Plant Name', 'Unit (OU id)', 'Kind (PBG / ABG)', 'Supplier Name', 'Supplier Number', 'PO No', 'BG Number', 'Bank', 'Branch', 'BG Amount', 'Currency',
  'Issue Date', 'Expiry Date', 'Claim Date', 'Electronic (Y / N)', 'Received From', 'Received Date', 'Handover to', 'Handover Date', 'Remarks',
  'Returned Date', 'Returned to (name)', 'Address', 'Mobile No', 'Letter Ref No', 'POD details'];
export async function template(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('BG Received');
  ws.addRow(TEMPLATE_COLS).font = { bold: true };
  ws.addRow(['Filtra', 1499, 'PBG', 'ACME ENGINEERING PVT LTD', '12345', '41123456', 'BG0012345', 'HDFC Bank', 'Andheri', 125000, 'INR', '2025-11-01', '2026-11-30', '2027-01-31', 'N', 'Purchase – R. Patil', '2025-11-10', 'AP – S. Shah', '2025-11-12', 'example row – delete']);
  ws.columns.forEach(c => { c.width = 18; });
  const n = wb.addWorksheet('Notes');
  ['Dates as YYYY-MM-DD or real Excel dates. "BG Issue Dt / Validity" of the tracker is split into Issue Date and Expiry Date (Mitesh 25-Dec 15:01).',
   'Unit (OU id): 722 Taloja / Mumbai, 102 Dadra, 1193 Dahej, 1499 Lote (Filtra), 1801 Mundra. Returned guarantees: fill the Returned columns (sheet "BG Returned" of the tracker).',
   'The portal checks each row (PO in Oracle, amounts, dates); a second AP user approves the load (maker-checker).'].forEach(t => n.addRow([t]));
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const cell = (v: unknown): string | null => {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object' && 'result' in (v as any)) return cell((v as any).result);
  if (typeof v === 'object' && 'text' in (v as any)) return String((v as any).text).trim();
  return String(v).trim();
};
const asDate = (v: string | null): string | null => {
  if (!v) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/.exec(v);
  if (m) { const y = m[3].length === 2 ? `20${m[3]}` : m[3]; return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; }
  return null;
};
export async function parseUpload(buf: Buffer): Promise<{ rows: (BgInput & { row: number; returned?: Record<string, string | null> })[]; problems: string[] }> {
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any);
  const ws = wb.getWorksheet('BG Received') ?? wb.worksheets[0];
  if (!ws) return { rows: [], problems: ['No sheet "BG Received"'] };
  const head = (ws.getRow(1).values as unknown[]).slice(1).map(v => cell(v) ?? '');
  const idx = (name: string) => head.findIndex(h => h.toLowerCase() === name.toLowerCase());
  const miss = ['Unit (OU id)', 'Kind (PBG / ABG)', 'Supplier Name', 'PO No', 'BG Number', 'BG Amount', 'Expiry Date'].filter(c => idx(c) < 0);
  if (miss.length) return { rows: [], problems: [`Columns missing (use the template): ${miss.join(', ')}`] };
  const rows: (BgInput & { row: number; returned?: Record<string, string | null> })[] = []; const problems: string[] = [];
  ws.eachRow({ includeEmpty: false }, (r, n) => {
    if (n === 1) return;
    const v = (r.values as unknown[]).slice(1);
    const g = (c: string) => { const i = idx(c); return i < 0 ? null : cell(v[i]); };
    if (!g('BG Number') && !g('PO No')) return;
    if (/example row/i.test(g('Remarks') ?? '')) return;
    const b: BgInput = { kind: (g('Kind (PBG / ABG)') ?? '').toUpperCase() as 'PBG' | 'ABG', orgId: Number(g('Unit (OU id)')), plant: g('Plant Name'), supplierName: g('Supplier Name') ?? '', supplierNumber: g('Supplier Number'),
      poNumber: g('PO No') ?? '', bgNumber: g('BG Number') ?? '', bankName: g('Bank'), bankBranch: g('Branch'), amount: Number(String(g('BG Amount') ?? '').replace(/,/g, '')), currency: (g('Currency') ?? 'INR').toUpperCase(),
      issueDate: asDate(g('Issue Date')), expiryDate: asDate(g('Expiry Date')) ?? '', claimDate: asDate(g('Claim Date')), electronic: /^y/i.test(g('Electronic (Y / N)') ?? ''),
      receivedFrom: g('Received From'), receivedDate: asDate(g('Received Date')), handoverTo: g('Handover to'), handoverDate: asDate(g('Handover Date')), remarks: g('Remarks') };
    const c = checkBg(b);
    if (![722, 102, 1193, 1499, 1801].includes(b.orgId)) c.problems.push('Unit (OU id) not one of 722, 102, 1193, 1499, 1801');
    if (c.problems.length) problems.push(`Row ${n}: ${c.problems.join('; ')}`);
    const returned = g('Returned Date') ? { returnedDate: asDate(g('Returned Date')), returnedTo: g('Returned to (name)'), address: g('Address'), mobile: g('Mobile No'), letterRef: g('Letter Ref No'), pod: g('POD details') } : undefined;
    rows.push({ ...b, row: n, returned, ...(c.warnings.length ? { remarks: [b.remarks, ...c.warnings.map(w => `Check: ${w}`)].filter(Boolean).join(' | ') } : {}) });
  });
  return { rows, problems };
}
