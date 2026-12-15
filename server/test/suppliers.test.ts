import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { setOracleSource, type Row } from '../src/lib/oracle.js';
import { bankChecks, decrypt, encrypt, gstinCheckDigit, gstSiteChecks, panChecks } from '../src/lib/kyc.js';
import { supplierTick } from '../src/lib/supplierCreate.js';
import { mergeParties, nameScore, parseEu, parseOfac, parseUk, parseUn, saveEntries, setFetcher, downloadList } from '../src/lib/sanctions.js';
import { PW, freshApp, lastMail, makeUser, resetDb, signIn } from './helpers.js';

let data: Record<string, Row[]> = {};
// fake XXDK_AP_PORTAL_PKG: records calls; imports finish at once
const calls: { proc: string; binds: Record<string, unknown> }[] = [];
let sitesState: any[] = []; let failBank = false; let lastPayload: any = null; let rejectOnce = false; let reloaded: any = null;
let rejectContact = false; let contactsState: any[] = [];
const regs = new Map<number, Record<string, unknown>>();
setOracleSource({
  async select(sql, binds) {
    const view = sql.match(/xxdk_ap_portal_(\w+_v)/i)![1].toLowerCase();
    if (view === 'sup_v' && /vendor_site_id IN/.test(sql))
      return Object.values(binds ?? {}).map(v => ({ vendor_site_id: v, ...(regs.get(Number(v)) ?? {}) }));
    return data[view] ?? [];
  },
  async call(plsql, binds) {
    const proc = plsql.match(/xxdk_ap_portal_pkg\.(\w+)/)![1];
    calls.push({ proc, binds });
    if (proc === 'load_supplier') {
      lastPayload = JSON.parse(String(binds.payload));
      sitesState = lastPayload.sites.map((x: any) => ({ siteCode: x.siteCode, orgId: x.orgId, status: 'NEW' }));
      contactsState = (lastPayload.contacts ?? []).map((c: any) => ({ siteCode: lastPayload.sites.find((x: any) => x.key === c.siteKey).siteCode, status: 'NEW' }));
      return { request_id: 101, next: lastPayload.vendorId ? 'SITES' : 'SUPPLIER', status: 'S', message: 'Loaded' };
    }
    if (proc === 'request_status') return { phase: 'C', status: 'C', completion_text: 'Normal' };
    if (proc === 'submit_import' && binds.what === 'CONTACTS') { contactsState.forEach(c => { c.status = 'REJECTED'; }); return { request_id: 104, status: 'S', message: 'submitted' }; }
    // v47d (3.66): package v3.8 contact API
    if (proc === 'create_contact') return { vendor_contact_id: 66, status: 'S', message: `Contact created on site ${binds.vendor_site_id} (contact 66)` };
    if (proc === 'submit_import') {
      if (binds.what === 'SITES' && rejectOnce) { rejectOnce = false; const x = sitesState.find(y => y.orgId === binds.org_id)!; x.status = 'REJECTED'; x.reject = 'AP_INVALID_TCA_ERROR'; }
      else if (binds.what === 'SITES') sitesState.filter(x => x.orgId === binds.org_id && x.status === 'NEW').forEach((x, i) => { x.status = 'PROCESSED'; x.vendorSiteId = 7000 + x.orgId + i * 10 + sitesState.indexOf(x); });
      return { request_id: 102, status: 'S', message: 'submitted' };
    }
    // v46i (3.42 pt 7): package v3.5 reload of corrected rejected sites
    if (proc === 'reload_sites') {
      reloaded = JSON.parse(String(binds.payload));
      for (const r of reloaded.sites) { const x = sitesState.find(y => y.siteCode === r.siteCode && y.orgId === r.orgId && y.status === 'REJECTED'); if (x) { x.status = 'NEW'; delete x.reject; } }
      return { request_id: 103, status: 'S', message: `Reloaded ${reloaded.sites.length} corrected site(s); SITES import request 103` };
    }
    if (proc === 'load_result') return { res_clob: JSON.stringify({ vendorId: 9001, supplierNumber: '40001', supplierStatus: 'PROCESSED', sites: sitesState, contacts: rejectContact ? contactsState : [] }) };
    if (proc === 'set_bank' || proc === 'change_site_bank') return failBank ? { status: 'E', message: 'Bank account: IFSC not found' } : { ext_bank_account_id: 555, status: 'S', message: 'assigned' };
    if (proc === 'set_registrations') { regs.set(Number(binds.vendor_site_id), { pan: binds.pan, gstin: binds.gstin ?? 'URD', tds_section: binds.tds_section }); return { status: 'S', message: 'Registrations created' }; }
    if (proc === 'set_site_pay_method') return { status: 'S', message: `Default payment method ${binds.method} set on site ${binds.vendor_site_id}` };
    if (proc === 'hold_site' || proc === 'release_site') return { status: 'S', message: proc === 'hold_site' ? 'Payment hold set' : 'Payment hold released' };
    throw new Error('unexpected ' + proc);
  },
});

const PAN = 'AAKCA1234B';
const gst = (st: string, pan = PAN) => { const g = st + pan + '1Z'; return g + gstinCheckDigit(g); };
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF').toString('base64');

let app: FastifyInstance;
let fin1: string, fin2: string, fin3: string, md: string, cfo: string;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); setOracleSource(null); });
beforeEach(async () => {
  await resetDb(); data = {}; calls.length = 0; regs.clear(); failBank = false; rejectOnce = false; reloaded = null; rejectContact = false; contactsState = [];
  for (const u of ['fin1', 'fin2', 'fin3']) await makeUser(`${u}@dorfketal.com`, ['AP_FINANCE', 'AP_ADMIN']);   // v48e: settings by AP Admin
  await makeUser('md1@dorfketal.com', ['MASTER_DATA']);
  await makeUser('cfo1@dorfketal.com', ['CFO']);
  [fin1, fin2, fin3, md, cfo] = await Promise.all(['fin1', 'fin2', 'fin3', 'md1', 'cfo1'].map(u => signIn(app, `${u}@dorfketal.com`)));
  // every list has a fresh copy (D34: approvals wait when a list is older than 3 days)
  await pool.query(`UPDATE sanction_list SET status='OK', last_ok_at=now()`);
  await saveEntries('OFAC_SDN', [{ ref: '36', name: 'AEROCARIBBEAN AIRLINES', kind: 'Entity', program: 'CUBA' }]);
});

const post = (url: string, cookie: string, payload: object = {}) => app.inject({ method: 'POST', url, headers: { cookie }, payload });
const put = (url: string, cookie: string, payload: object) => app.inject({ method: 'PUT', url, headers: { cookie }, payload });
const get = (url: string, cookie: string) => app.inject({ method: 'GET', url, headers: { cookie } });

async function supplierSignIn(email: string) {
  const token = (await lastMail(email)).match(/token=([\w-]+)/)![1];
  // v44 item 1: the invite link first sends an e-mail code
  const ic = await app.inject({ method: 'POST', url: '/api/auth/invite-code', payload: { token } });
  expect(ic.json().needed).toBe(true);
  const code = (await lastMail(email)).match(/registration is (\d{6})/)![1];
  const r = await app.inject({ method: 'POST', url: '/api/auth/set-password', payload: { token, password: PW, code } });
  expect(r.statusCode).toBe(200);
  return signIn(app, email);
}
// v48a point 15: a new supplier's invitation waits for a second Finance user; the helper approves it (fin3) so the link goes out
const inviteOnly = (over: object = {}) => post('/api/suppliers/invite', fin1, { kind: 'NEW', legalName: 'Acme Chemicals Pvt Ltd', email: 'ravi@acmechem.example',
  ouIds: [722, 1193], purpose: 'PURCHASE & PAYMENT', sponsor: 'Priya Finance', justification: 'New solvent supplier', ...over });
async function invite(over: Record<string, unknown> = {}) {
  const r = await inviteOnly(over);
  if (r.statusCode === 200 && (over.kind ?? 'NEW') === 'NEW' && !over.internalEntry) {
    expect(r.json().status).toBe('PENDING_INVITE');
    const a = await post(`/api/suppliers/cases/${r.json().id}/approve-invite`, fin3, {});
    expect(a.statusCode).toBe(200);
  }
  return r;
}
const doc = (s: string, kind: string, refId?: number) => post('/api/supplier/docs', s, { kind, refId, fileName: `${kind}.pdf`, mime: 'application/pdf', base64: PDF });

/** Fills the 7 steps the way the wizard does (save on Next) and returns the supplier cookie. */
async function register(email = 'ravi@acmechem.example', over: { name?: string; pan?: string; gst?: any[]; msme?: object; bankName?: string } = {}) {
  const s = await supplierSignIn(email);
  const pan = over.pan ?? PAN;
  let r = await put('/api/supplier/registration/0', s, { d: { legalName: over.name ?? 'ACME CHEMICALS PRIVATE LIMITED', trade: 'Acme', constitution: 'Company', domestic: 'Domestic',
    business: 'Service provider', goods: 'Both', cin: 'U24100MH2015PTC123456', currency: 'INR', purpose: 'Solvents and services', iec: 'No' }, goTo: 1 });
  expect(r.json().errors).toEqual({});
  r = await put('/api/supplier/registration/1', s, { d: { pan, s194q: 'Yes' }, goTo: 2 });
  expect(Object.keys(r.json().errors)).toEqual(['panDoc']);                 // per-step validation: PAN copy missing
  await doc(s, 'PAN');
  r = await put('/api/supplier/registration/1', s, { d: { pan, s194q: 'Yes' }, goTo: 2 });
  expect(r.json().errors).toEqual({});
  const rows = over.gst ?? [{ regType: 'Registered', gstin: gst('27', pan), addressLine1: 'Plot 5, MIDC', city: 'Taloja', stateCode: '27', pin: '410208' },
                            { regType: 'Registered', gstin: gst('24', pan), addressLine1: 'Plot 88, GIDC', city: 'Dahej', stateCode: '24', pin: '392130' }];
  r = await put('/api/supplier/registration/2', s, { gst: rows, goTo: 3 });
  const saved = r.json().gst as { id: number; regType: string }[];
  for (const g of saved) await doc(s, g.regType === 'Unregistered' ? 'GST_DECL' : 'GST', g.id);
  r = await put('/api/supplier/registration/2', s, { gst: saved, goTo: 3 });
  expect(r.json().errors).toEqual({});
  r = await put('/api/supplier/registration/3', s, { d: { msme: 'Yes', udyam: 'UDYAM-MH-33-0012345', enterprise: 'Micro', activity: 'SERVICE', year: '2025-26', msmeDate: '2025-06-12', ...over.msme }, goTo: 4 });
  await doc(s, (over.msme as any)?.msme === 'No' ? 'MSME_DECL' : 'UDYAM');
  r = await put('/api/supplier/registration/4', s, { d: { bankName: over.bankName ?? 'ACME CHEMICALS PVT LTD', acctType: 'Current', ifsc: 'HDFC0001234' }, account: { acct: '50200012345678', acct2: '50200012345678' }, goTo: 5 });
  expect(Object.keys(r.json().errors)).toEqual(['cheque']);
  await doc(s, 'CHEQUE');
  r = await put('/api/supplier/registration/5', s, { d: { first: 'Ravi', last: 'Kulkarni', title: 'Accounts Manager', phone: '9820000000', cemail: email }, goTo: 6 });
  expect(r.json().errors).toEqual({});
  r = await put('/api/supplier/registration/6', s, { d: { decl: true } });
  return s;
}
const caseId = async () => Number((await pool.query('SELECT max(id) id FROM supplier_case')).rows[0].id);
const dkFill = (id: number, c = fin2, over: object = {}) => put(`/api/suppliers/cases/${id}/dk`, c, { payGroup: 'OTHERS', terms: '45 days credit from Date of Invoice',
  method: 'DK_ELEC_METHOD', tdsList: ['Sec. 194(C)-Company - Contractors @ 2%'], goods194q: true, liability: '221101', advance: '436401', dmReturns: 'Yes', ...over });

describe('KYC rules (prototype areas)', () => {
  it('PAN holder type, GSTIN check digit / PAN / state, bank name match, encryption', () => {
    expect(panChecks(PAN, 'Company', 'Acme Chemicals').find(c => c.check === 'Holder type vs constitution')!.result).toBe('PASS');
    expect(panChecks(PAN, 'Individual', 'Acme').find(c => c.check === 'Holder type vs constitution')!.result).toBe('FAIL');
    const ok = gstSiteChecks({ regType: 'Registered', gstin: gst('27'), stateCode: '27' }, PAN, 1);
    expect(ok.filter(c => c.result === 'FAIL')).toEqual([]);
    expect(ok[0].area).toBe('GST site 1');
    expect(gstSiteChecks({ regType: 'Registered', gstin: gst('27'), stateCode: '24' }, PAN, 1).some(c => c.check === 'State code vs address' && c.result === 'FAIL')).toBe(true);
    expect(gstSiteChecks({ regType: 'Unregistered', stateCode: '27' }, PAN, 2)[0].result).toBe('WARN');
    expect(bankChecks({ domestic: true, ifsc: 'HDFC0001234', account: '12345678901', account2: '12345678901', holderName: 'Someone Else Traders', hasCheque: true }, 'Acme Chemicals', true)
      .find(c => c.check === 'Name on account')!.result).toBe('FAIL');
    expect(decrypt(encrypt('50200012345678'))).toBe('50200012345678');
  });
  it('sanction list parsers read the official formats', () => {
    expect(parseOfac('36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Linked To: X"\n')[0].details).toMatchObject({ Programme: 'CUBA', Remarks: 'Linked To: X' });
    expect(mergeParties(parseOfac('36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- \n173,"ANGLO-CARIBBEAN CO., LTD.",-0- ,"CUBA",-0- ,-0- \n2674,"ABASTECEDORA NAVAL",individual,"CUBA",-0-\n')).entries)
      .toEqual([{ ref: '36', name: 'AEROCARIBBEAN AIRLINES', kind: 'Entity', program: 'CUBA', country: null },
                { ref: '173', name: 'ANGLO-CARIBBEAN CO., LTD.', kind: 'Entity', program: 'CUBA', country: null },
                { ref: '2674', name: 'ABASTECEDORA NAVAL', kind: 'Individual', program: 'CUBA', country: null }]);
    const un = parseUn('<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL><FIRST_NAME>ABDUL</FIRST_NAME><SECOND_NAME>RAHMAN</SECOND_NAME><UN_LIST_TYPE>Al-Qaida</UN_LIST_TYPE><REFERENCE_NUMBER>QDi.1</REFERENCE_NUMBER><INDIVIDUAL_ALIAS><ALIAS_NAME>Abu X</ALIAS_NAME></INDIVIDUAL_ALIAS></INDIVIDUAL></INDIVIDUALS><ENTITIES><ENTITY><FIRST_NAME>AL-HARAMAIN &amp; CO</FIRST_NAME><UN_LIST_TYPE>Al-Qaida</UN_LIST_TYPE><REFERENCE_NUMBER>QDe.1</REFERENCE_NUMBER></ENTITY></ENTITIES></CONSOLIDATED_LIST>');
    expect(un.map(e => e.name)).toEqual(['ABDUL RAHMAN', 'Abu X', 'AL-HARAMAIN & CO']);
    const eu = parseEu('fileGenerationDate;Entity_LogicalId;Subject_type;NameAlias_WholeName;Programme\n2026-11-20;13;enterprise;Saddam Construction Co;IRQ\n2026-11-20;14;person;John Smith;BLR\n');
    expect(mergeParties(eu).entries).toEqual([{ ref: '13', name: 'Saddam Construction Co', kind: 'Entity', program: 'IRQ', country: null, details: undefined }, { ref: '14', name: 'John Smith', kind: 'Individual', program: 'BLR', country: null, details: undefined }]);
    expect(mergeParties(eu).parties.get('13')).toMatchObject({ Subject_type: ['enterprise'], Programme: ['IRQ'] });
    const uk = parseUk('Report Date: 20-Nov-2026\nName 6,Name 1,Name 2,Name 3,Name 4,Name 5,Group Type,Regime,Unique ID\nPETROCHEM FZE,,,,,,Entity,Iran,UK001\nIVANOV,IVAN,,,,,Individual,Russia,UK002\n');
    expect(uk.map(e => e.name)).toEqual(['PETROCHEM FZE', 'IVAN IVANOV']);
  });
  it('sanction match compares whole names: one shared word is not a match (Mitesh 20-Nov)', () => {
    for (const [a, b] of [['CANARA LOGISTICS', 'CANARA'], ['Chandra, Mr. Ankit', 'CHANDRA'], ['Anwar, Mohammad', 'Mohammad'], ['HOTEL SILVER ROCK', 'Silver'], ['SHREE MAHADEV ROADWAYS', 'MAHADEV'], ['ABDUL KARIM FURNISHING', 'Abdul Karim'],
        ['MAK Enterprises', 'KAFAK ENTERPRISES LIMITED'], ['PIONEER CHEMICAL INDUSTRIES PVT LTD', 'Pioneer Energy Industries'], ['Ranjeeta Singh', 'Manjeet SINGH'],
        ['M R Engineering', 'SMT Engineering'], ['Chemo India', 'CHEM'], ['Spincotech Pvt. Ltd.', 'LLC Incotech'], ['ARVAL INDIA PRIVATE LIMITED', 'NARVAL'], ['KIM AND CHO', 'KIM, Chol'], ['MOL LOGISTICS (INDIA) PVT. LTD.', 'M9 LOGISTICS CO., LTD'], ['Shree Engineering Co.', 'T.M.G. Engineering Limited'], ['Shree Engineering Co.', 'MCS ENGINEERING']])
      expect(nameScore(a, b)).toBeLessThan(0.85);
    for (const [a, b] of [['Aerocaribbean Airline Ltd', 'AEROCARIBBEAN AIRLINES'], ['Chandra, Ankit', 'Ankit CHANDRA'], ['PETROCHEM FZE', 'PETROCHEM F.Z.E.'], ['TMG Engineering Ltd', 'T.M.G. ENGINEERING LIMITED'], ['Mohammed Ali Hassan', 'MOHAMMAD ALI HASSAN'], ['Kafak Enterprises', 'KAFAK ENTERPRISES LIMITED'], ['Mohammad Yusuf', 'Muhammad YUSUF'], ['CJ Shah and Co', 'C. J. SHAH AND CO.']])
      expect(nameScore(a, b)).toBeGreaterThanOrEqual(0.85);
  });
  it('a failed or empty download keeps the last good copy', async () => {
    await resetDb();
    setFetcher(async () => 'garbage without names');
    expect((await downloadList('OFAC_SDN')).ok).toBe(false);
    setFetcher(async u => u.endsWith('ALT.CSV') ? '36,12,"aka","AERO-CARIBBEAN",-0-\n' : u.endsWith('ADD.CSV') ? '36,25,-0-,"Havana",Cuba,-0-\n' : '36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA"\n');
    expect(await downloadList('OFAC_SDN')).toEqual({ ok: true, entries: 2 });
    expect((await pool.query(`SELECT count(DISTINCT name)::int n FROM sanction_entry WHERE list_code='OFAC_SDN'`)).rows[0].n).toBe(2);
    expect((await pool.query(`SELECT details FROM sanction_party WHERE list_code='OFAC_SDN' AND ref='36'`)).rows[0].details).toMatchObject({ Address: ['Havana, Cuba'] });
    setFetcher(async () => { throw new Error('HTTP 503 from sanctionslistservice.ofac.treas.gov'); });
    expect((await downloadList('OFAC_SDN')).ok).toBe(false);
    const l = (await pool.query(`SELECT status, entries, last_ok_at, error FROM sanction_list WHERE code='OFAC_SDN'`)).rows[0];
    expect(l.status).toBe('FAILED'); expect(l.entries).toBe(2); expect(l.last_ok_at).not.toBeNull(); expect(l.error).toMatch(/503/);
  });
});

describe('vendor onboarding to the prototype (FSD A1-A4, Module A)', () => {
  it('new supplier: invite → 7 steps → submit → DK-only fields → approve (not the inviter) → Master Data creates GST site x OU x TDS sites', async () => {
    expect((await invite()).statusCode).toBe(200);
    const id = await caseId();
    const s = await register();
    expect((await post('/api/supplier/submit', s)).json()).toEqual({ ok: true, status: 'SUBMITTED' });

    // inviter cannot review or approve
    expect((await dkFill(id, fin1)).statusCode).toBe(403);
    let v = (await get(`/api/suppliers/cases/${id}`, fin1)).json();
    expect(v.block).toMatch(/You invited this supplier/);
    expect(v.d.pan).toBe('XXXXX1234X');                                       // masked for Finance
    expect(v.msmeDff).toMatchObject({ ATTRIBUTE1: 'YES', ATTRIBUTE3: 'Micro', ATTRIBUTE6: 'SERVICE' });
    expect(v.lists.tds.some((t: any) => t.code.includes('-Individual'))).toBe(false);   // TDS list follows the constitution
    // MSME Micro: terms over 45 days are refused at approval
    expect((await dkFill(id, fin2, { terms: '60 Days Credit from Invoice Date' })).json().block).toMatch(/MSME payment terms over 45 days/);
    expect((await dkFill(id)).json().block).toBe('');
    expect((await post(`/api/suppliers/cases/${id}/approve`, fin2)).json().status).toBe('APPROVED');
    // 2 GST sites x 2 OUs x (194C + 194Q goods site) = 8 planned Oracle sites
    v = (await get(`/api/suppliers/cases/${id}`, md)).json();
    expect(v.oracleSites).toHaveLength(8);

    // Master Data: duplicate check first, then create
    expect((await post(`/api/suppliers/cases/${id}/oracle`, md, { action: 'CREATE' })).json().error).toMatch(/duplicate check first/);
    expect((await post(`/api/suppliers/cases/${id}/duplicates`, md)).json().rows).toEqual([]);
    expect((await post(`/api/suppliers/cases/${id}/oracle`, md, { action: 'CREATE' })).json().status).toBe('CREATING');
    for (let i = 0; i < 6; i++) await supplierTick();
    const k = (await pool.query('SELECT status, supplier_number, oracle_log FROM supplier_case WHERE id=$1', [id])).rows[0];
    expect(k.status).toBe('ACTIVE'); expect(k.supplier_number).toBe('40001');
    expect(lastPayload.sites.map((x: any) => x.siteCode).sort()).toEqual(['DAHEJ-194C', 'DAHEJ-194C', 'DAHEJ-194Q', 'DAHEJ-194Q', 'TALOJA-194C', 'TALOJA-194C', 'TALOJA-194Q', 'TALOJA-194Q']);
    expect(lastPayload.sites.filter((x: any) => x.primary === 'Y').map((x: any) => x.orgId).sort()).toEqual([1193, 722]);
    expect(lastPayload.contacts).toHaveLength(2);        // one per GST address, not per TDS site or OU (AP_VEN_CONTACT_DUP_NAME)
    expect(lastPayload.sites[0]).toMatchObject({ payOn: 'RECEIPT', createDebitMemo: 'Y', terms: '45 days credit from Date of Invoice', liabCcid: 662262 });
    expect(lastPayload.msme).toMatchObject({ flag: 'YES', category: 'Micro', udyam: 'UDYAM-MH-33-0012345' });
    expect(calls.filter(c => c.proc === 'set_site_pay_method').map(c => c.binds.method)).toEqual(Array(8).fill('DK_ELEC_METHOD'));
    const reg = calls.filter(c => c.proc === 'set_registrations').map(c => c.binds);
    expect(reg.find(r => r.tds_section === 'SEC. 194(Q)')).toBeTruthy();
    expect(new Set(reg.map(r => r.party_class))).toEqual(new Set(['Intrastate', 'Interstate']));
  });

  it('v46i / v47c: a rejected site shows Oracle\'s reason by unit name; Retry loads the corrected site and every OU still waiting (package v3.7 reload_sites)', async () => {
    await invite(); const id = await caseId(); const s = await register();
    await post('/api/supplier/submit', s); await dkFill(id); await post(`/api/suppliers/cases/${id}/approve`, fin2);
    await post(`/api/suppliers/cases/${id}/duplicates`, md);
    rejectOnce = true;
    expect((await post(`/api/suppliers/cases/${id}/oracle`, md, { action: 'CREATE' })).json().status).toBe('CREATING');
    for (let i = 0; i < 6; i++) await supplierTick();
    let k = (await pool.query('SELECT status, oracle_step, oracle_log, site_reload FROM supplier_case WHERE id=$1', [id])).rows[0];
    expect(k.status).toBe('ORACLE_ERROR'); expect(k.oracle_step).toBe('WAIT_SITES');
    const err = JSON.stringify(k.oracle_log);
    expect(err).toMatch(/Site import rejected: \S+ \((Taloja \/ Mumbai|Dahej)\) AP_INVALID_TCA_ERROR/);
    expect(err).not.toMatch(/\/722|\/1193/);                                       // no OU id in the message
    // v47c (3.65): the sites still waiting with the old values go to the reload too (package v3.7 corrects them in place)
    const notCreated = sitesState.filter(x => x.status !== 'PROCESSED').map(x => `${x.siteCode}/${x.orgId}`).sort();
    expect(sitesState.some(x => x.status === 'NEW')).toBe(true);
    expect((await post(`/api/suppliers/cases/${id}/retry`, md)).statusCode).toBe(200);
    expect((await pool.query('SELECT site_reload FROM supplier_case WHERE id=$1', [id])).rows[0].site_reload).toBe(true);
    for (let i = 0; i < 8; i++) await supplierTick();
    expect(calls.filter(c => c.proc === 'reload_sites')).toHaveLength(1);
    expect(reloaded.vendorId).toBe(9001);
    expect(reloaded.sites.map((x: any) => `${x.siteCode}/${x.orgId}`).sort()).toEqual(notCreated);
    expect(reloaded.sites.every((x: any) => 'address1' in x)).toBe(true);
    k = (await pool.query('SELECT status, site_reload FROM supplier_case WHERE id=$1', [id])).rows[0];
    expect(k.status).toBe('ACTIVE'); expect(k.site_reload).toBe(false);
  });

  it('v47d: a contact the import rejects without a reason is created through Oracle\'s contact API (package v3.8 create_contact), once per address', async () => {
    await invite(); const id = await caseId(); const s = await register();
    await post('/api/supplier/submit', s); await dkFill(id); await post(`/api/suppliers/cases/${id}/approve`, fin2);
    await post(`/api/suppliers/cases/${id}/duplicates`, md);
    rejectContact = true;
    expect((await post(`/api/suppliers/cases/${id}/oracle`, md, { action: 'CREATE' })).json().status).toBe('CREATING');
    for (let i = 0; i < 12; i++) await supplierTick();
    const k = (await pool.query('SELECT status, oracle_log FROM supplier_case WHERE id=$1', [id])).rows[0];
    expect(k.status).toBe('ACTIVE');
    const cc = calls.filter(c => c.proc === 'create_contact');
    expect(cc).toHaveLength(lastPayload.contacts.length);
    expect(JSON.parse(cc[0].binds.payload)).toMatchObject({ firstName: 'Ravi', lastName: 'Kulkarni', email: expect.any(String) });
    const lg = k.oracle_log as any[];
    expect(lg.find(e => e.step === 'WAIT_CONTACTS' && e.status === 'WARN').message).toMatch(/no reason given by Oracle.*contact API/);
    expect(lg.filter(e => e.step === 'CONTACT_API' && e.status === 'OK')).toHaveLength(lastPayload.contacts.length);
    expect(calls.findIndex(c => c.proc === 'create_contact')).toBeLessThan(calls.findIndex(c => c.proc === 'set_bank'));
  });

  it('Master Data cannot be the approver, links to an Oracle duplicate instead of creating, and stops on a bank clash', async () => {
    await makeUser('both@dorfketal.com', ['AP_FINANCE', 'MASTER_DATA']);
    const both = await signIn(app, 'both@dorfketal.com');
    await invite({ ouIds: [722] }); const id = await caseId();
    const s = await register('ravi@acmechem.example', { gst: [{ regType: 'Registered', gstin: gst('27'), addressLine1: 'Plot 5', city: 'Taloja', stateCode: '27', pin: '410208' }] });
    await post('/api/supplier/submit', s);
    await dkFill(id, both, { goods194q: false });
    expect((await post(`/api/suppliers/cases/${id}/approve`, both)).statusCode).toBe(200);
    expect((await post(`/api/suppliers/cases/${id}/duplicates`, both)).statusCode).toBe(200);
    expect((await post(`/api/suppliers/cases/${id}/oracle`, both, { action: 'CREATE' })).json().error).toMatch(/segregation of duties/);
    // same PAN in Oracle: create refused, link adds the missing site
    data.sup_v = [{ vendor_id: 3001, supplier_number: '10050', vendor_name: 'ACME CHEMICALS PVT LTD', pan: PAN, gstin: gst('27'), org_id: 102, vendor_site_id: 88, vendor_site_code: 'MUMBAI', tds_section: null }];
    const dup = (await post(`/api/suppliers/cases/${id}/duplicates`, md)).json();
    expect(dup.rows.map((r: any) => r.rule)).toContain('Same PAN on active supplier');
    expect((await post(`/api/suppliers/cases/${id}/oracle`, md, { action: 'CREATE' })).json().error).toMatch(/Link existing/);
    expect((await post(`/api/suppliers/cases/${id}/oracle`, md, { action: 'LINK' })).json().status).toBe('CREATING');
    await supplierTick(); await supplierTick();
    expect(lastPayload.vendorId).toBe(3001);
    expect(lastPayload.sites).toHaveLength(1);
    // bank clash on another case: STOP back to Finance
    await pool.query(`UPDATE supplier_case SET status='APPROVED', dup='{"rows":[{"rule":"Same bank account on a different supplier","result":"FAIL","vendorId":5,"supplierNumber":"9","vendorName":"X"}]}' WHERE id=$1`, [id]);
    expect((await post(`/api/suppliers/cases/${id}/oracle`, md, { action: 'LINK' })).json().error).toMatch(/possible fraud/);
    expect((await post(`/api/suppliers/cases/${id}/oracle`, md, { action: 'STOP', note: 'Account on another supplier' })).json().status).toBe('SUBMITTED');
  });

  it('sanction screening: a possible match blocks approval; the inviter cannot clear it; CFO confirms a true match', async () => {
    await invite({ legalName: 'Aerocaribbean Airlines', email: 'ops@aero.example', ouIds: [722] }); const id = await caseId();
    const s = await register('ops@aero.example', { name: 'AEROCARIBBEAN AIRLINES', bankName: 'AEROCARIBBEAN AIRLINES',
      gst: [{ regType: 'Registered', gstin: gst('27'), addressLine1: 'x', city: 'Taloja', stateCode: '27', pin: '410208' }] });
    expect((await post('/api/supplier/submit', s)).statusCode).toBe(200);
    await dkFill(id, fin2, { goods194q: false });
    expect((await post(`/api/suppliers/cases/${id}/approve`, fin2)).json().error).toMatch(/possible sanction match/);
    const list = (await get('/api/sanctions', fin2)).json();
    const hit = list.hits.find((h: any) => h.subject === `CASE:${id}`);
    expect(hit).toMatchObject({ list_code: 'OFAC_SDN', entry_name: 'AEROCARIBBEAN AIRLINES', score: 100, status: 'POSSIBLE' });
    const det = (await get(`/api/sanctions/hits/${hit.id}/details`, fin3)).json();
    expect(det.entry).toMatchObject({ name: 'AEROCARIBBEAN AIRLINES', ref: '36', link: 'https://sanctionssearch.ofac.treas.gov/Details.aspx?id=36' });
    expect(det.supplier).toMatchObject({ source: 'Portal registration', legalName: 'AEROCARIBBEAN AIRLINES', pan: 'XXXXX1234X' });
    expect((await post(`/api/sanctions/hits/${hit.id}/false-positive`, fin1, { reason: 'Different company' })).statusCode).toBe(403);
    expect((await post(`/api/sanctions/hits/${hit.id}/true-match`, fin3, { reason: 'Same airline' })).json().status).toBe('AWAITING_CFO');
    expect(await lastMail('fin2@dorfketal.com')).toMatch(/new possible match/);                // Finance alerted at submission
    expect(await lastMail('cfo1@dorfketal.com')).toMatch(/TRUE MATCH and it needs your decision/);
    expect((await post(`/api/sanctions/hits/${hit.id}/cfo`, fin3, { confirm: true, note: 'x' })).statusCode).toBe(403);   // role
    expect((await post(`/api/sanctions/hits/${hit.id}/cfo`, cfo, { confirm: true, note: 'Confirmed on OFAC' })).statusCode).toBe(200);
    expect((await pool.query('SELECT status, sanction FROM supplier_case WHERE id=$1', [id])).rows[0]).toEqual({ status: 'REJECTED', sanction: 'TRUE_MATCH' });
    expect(await lastMail('fin3@dorfketal.com')).toMatch(/confirmed the TRUE MATCH/);
  });

  it('stale sanction lists make approvals wait; a cleared false positive lets another Finance user approve', async () => {
    await invite({ legalName: 'Aerocaribbean Airlines', email: 'ops@aero.example', ouIds: [722] }); const id = await caseId();
    const s = await register('ops@aero.example', { name: 'AEROCARIBBEAN AIRLINES', bankName: 'AEROCARIBBEAN AIRLINES',
      gst: [{ regType: 'Registered', gstin: gst('27'), addressLine1: 'x', city: 'Taloja', stateCode: '27', pin: '410208' }] });
    await post('/api/supplier/submit', s);
    await dkFill(id, fin2, { goods194q: false });
    const hit = (await get('/api/sanctions', fin2)).json().hits[0];
    expect((await post(`/api/sanctions/hits/${hit.id}/false-positive`, fin2, { reason: 'Indian chemicals trader, not the airline' })).statusCode).toBe(200);
    expect((await post(`/api/suppliers/cases/${id}/approve`, fin2)).json().error).toMatch(/cleared this supplier's sanction match/);
    await pool.query(`UPDATE sanction_list SET last_ok_at = now() - interval '5 days' WHERE code='UN'`);
    expect((await post(`/api/suppliers/cases/${id}/approve`, fin3)).json().error).toMatch(/UN Security Council.*approvals wait/);
    await pool.query(`UPDATE sanction_list SET last_ok_at = now()`);
    expect((await post(`/api/suppliers/cases/${id}/approve`, fin3)).json().status).toBe('APPROVED');
  });

  it('reject & request changes returns the case to the supplier with the reason', async () => {
    await invite({ ouIds: [722] }); const id = await caseId();
    const s = await register('ravi@acmechem.example', { gst: [{ regType: 'Registered', gstin: gst('27'), addressLine1: 'x', city: 'Taloja', stateCode: '27', pin: '410208' }] });
    await post('/api/supplier/submit', s);
    expect((await post(`/api/suppliers/cases/${id}/return`, fin2, { note: 'Upload a clearer cancelled cheque' })).json().status).toBe('RETURNED');
    const me = (await get('/api/supplier/registration', s)).json();
    expect(me).toMatchObject({ status: 'RETURNED', reviewNote: 'Upload a clearer cancelled cheque', editable: true });
    expect(await lastMail('ravi@acmechem.example')).toMatch(/clearer cancelled cheque/);
  });

  it('existing Oracle supplier: lookup by PAN, second Finance user approves, Oracle sites prefilled; a new OU only adds that site', async () => {
    data.sup_v = [{ vendor_id: 514123, supplier_number: '13434', vendor_name: 'LEAP TRAVELS', pan: 'AAAFL1234C', gstin: gst('27', 'AAAFL1234C'), org_id: 722,
      vendor_site_id: 615496, vendor_site_code: 'MUMBAI-TDS', tds_section: 'Sec. 194(C)', address_line1: 'Andheri', city: 'Mumbai', state: 'Maharashtra', zip: '400069' }];
    const look = (await get('/api/suppliers/oracle-lookup?q=AAAFL1234C', fin1)).json().found;
    expect(look).toMatchObject({ supplierNumber: '13434', name: 'LEAP TRAVELS', pan: 'XXXXX1234X', siteOus: [722] });
    const r = await invite({ kind: 'EXISTING', oracleKey: '13434', legalName: '', email: 'acc@leap.example', ouIds: [722] });
    expect(r.json().status).toBe('PENDING_INVITE');
    const id = await caseId();
    expect((await post(`/api/suppliers/cases/${id}/approve-invite`, fin1)).statusCode).toBe(403);
    expect((await post(`/api/suppliers/cases/${id}/approve-invite`, fin2)).json().status).toBe('ACTIVE');    // portal access only
    const sites = (await pool.query('SELECT org_id, vendor_site_id, oracle_status FROM supplier_oracle_site WHERE case_id=$1', [id])).rows;
    expect(sites).toEqual([{ org_id: 722, vendor_site_id: '615496', oracle_status: 'DONE' }]);
    // later: Mundra wants to buy from it (A5) -> same case, Finance reviews only the new site
    expect((await invite({ kind: 'EXISTING', oracleKey: '13434', legalName: '', email: 'acc@leap.example', ouIds: [1801] })).json().status).toBe('PENDING_INVITE');
    expect((await post(`/api/suppliers/cases/${id}/approve-invite`, fin2)).json().status).toBe('SUBMITTED');
    await pool.query(`UPDATE supplier_case SET data = data || '{"constitution":"Firm","domestic":"Domestic"}' WHERE id=$1`, [id]);
    await pool.query(`INSERT INTO supplier_bank(case_id, ifsc, holder_name, account_type, account_last4, account_hash, account_enc) VALUES ($1,'HDFC0001234','LEAP TRAVELS','Current','1111','h','e')`, [id]);
    await pool.query(`UPDATE supplier_case SET checks='[]' WHERE id=$1`, [id]);
    await dkFill(id, fin3, { tdsList: ['Sec. 194(C)-Other Persons - Contractors @ 2%'], goods194q: false, terms: '30 Days Credit from Invoice Date' });
    await pool.query(`UPDATE supplier_case SET checks='[]' WHERE id=$1`, [id]);
    const k = (await pool.query('SELECT * FROM supplier_case WHERE id=$1', [id])).rows[0];
    expect(k.ou_ids.sort()).toEqual([1801, 722]);
  });

  it('settings keep their type; onboarding fields are a list setting changed by maker-checker', async () => {
    const r = await post('/api/masters/setting/requests', fin1, { action: 'UPDATE', key: 'onboarding_fields', values: { key: 'onboarding_fields', value: 'R' }, reason: 'test' });
    expect(r.json().error).toMatch(/list of values/);
    const ok = await post('/api/masters/setting/requests', fin1, { action: 'UPDATE', key: 'onboarding_fields', values: { key: 'onboarding_fields', value: { trade: 'R', quality: 'O' } }, reason: 'Trade name needed' });
    expect(ok.statusCode).toBe(200);
  });
});

describe('bank change after activation (FSD A6, TC-OB-05)', () => {
  it('penny-drop → callback (not the requester) → a different Finance user approves → Oracle change + hold → release', async () => {
    await invite({ ouIds: [722] }); const id = await caseId();
    const s = await register('ravi@acmechem.example', { gst: [{ regType: 'Registered', gstin: gst('27'), addressLine1: 'x', city: 'Taloja', stateCode: '27', pin: '410208' }] });
    await post('/api/supplier/submit', s); await dkFill(id, fin2, { goods194q: false });
    await post(`/api/suppliers/cases/${id}/approve`, fin2); await post(`/api/suppliers/cases/${id}/duplicates`, md);
    await post(`/api/suppliers/cases/${id}/oracle`, md, { action: 'CREATE' });
    for (let i = 0; i < 6; i++) await supplierTick();
    expect((await pool.query('SELECT status FROM supplier_case WHERE id=$1', [id])).rows[0].status).toBe('ACTIVE');

    const r = await post('/api/supplier/bank-change', s, { acct: '00012345678901', acct2: '00012345678901', ifsc: 'HDFC0000216', holderName: 'ACME CHEMICALS PRIVATE LIMITED',
      acctType: 'Current', reason: 'Moved to HDFC', letter: { fileName: 'letter.pdf', mime: 'application/pdf', base64: PDF } });
    expect(r.statusCode).toBe(200);
    expect(await lastMail('ravi@acmechem.example')).toMatch(/change of your bank account/);
    const bid = r.json().id;
    expect((await post(`/api/bank-changes/${bid}/callback`, fin1, { note: 'called', contact: 'Anil' })).json().error).toMatch(/Penny-drop first/);
    expect((await post(`/api/bank-changes/${bid}/penny`, fin1, { note: 'Bank confirmed name ACME CHEMICALS' })).statusCode).toBe(200);
    expect((await post(`/api/bank-changes/${bid}/callback`, fin1, { note: 'Confirmed', contact: 'ravi@acmechem.example' })).json().error).toMatch(/other than the one who made the request/);
    expect((await post(`/api/bank-changes/${bid}/callback`, fin1, { note: 'Confirmed by phone', contact: 'Anil Kulkarni, CFO, 9820000001' })).statusCode).toBe(200);
    expect((await post(`/api/bank-changes/${bid}/approve`, fin1, { note: 'Approve it' })).statusCode).toBe(403);
    const a = (await post(`/api/bank-changes/${bid}/approve`, fin2, { note: 'Checked' })).json();
    expect(a).toMatchObject({ oracle_status: 'DONE', hold_status: 'HELD' });
    expect(calls.filter(c => c.proc === 'change_site_bank')).toHaveLength(1);
    expect(calls.filter(c => c.proc === 'hold_site')).toHaveLength(1);
    expect((await post(`/api/bank-changes/${bid}/release`, fin3, { note: 'First run checked' })).json()).toMatchObject({ status: 'DONE', hold_status: 'RELEASED' });
    expect((await pool.query('SELECT account_last4 FROM supplier_bank WHERE case_id=$1', [id])).rows[0].account_last4).toBe('8901');
  });
});

describe('v27: TDS site choices, TDS list by constitution, live checks', () => {
  it('maps Oracle tax names to the supplier groups and hides WCT', async () => {
    const { tdsGroupOf } = await import('../src/routes/suppliers.js');
    expect(tdsGroupOf('TDS Indv. - Prof. Fees @ 10%')).toBe('Individual');
    expect(tdsGroupOf('TDS Others - Com/Brok. @ 5%')).toBe('Others');
    expect(tdsGroupOf('TDS - Payment to Non-Resident @ 10% - Individual')).toBe('Foreign');
    expect(tdsGroupOf('Pur - WCT @ 2%')).toBe('Hidden');
    expect(tdsGroupOf('Sec. 194(C)-Company - Contractors @ 2%')).toBe('Others');
  });
  it('old single-TDS choices read as the new site choice', async () => {
    const { siteChoice } = await import('../src/routes/suppliers.js');
    expect(siteChoice({ tds: 'No Taxes Applicable', goods194q: true })).toEqual({ tdsList: [], goods194q: true, plainSite: true });
    expect(siteChoice({ tds: 'X', goods194q: false })).toEqual({ tdsList: ['X'], goods194q: false, plainSite: false });
    expect(siteChoice({ tdsList: ['A', 'B'], plainSite: true })).toEqual({ tdsList: ['A', 'B'], goods194q: false, plainSite: true });
  });
  it('six site cases (Mitesh 21-Nov): 194Q only = one site per GST x OU; 194Q + plain needs a reason; two service sections; live checks', async () => {
    expect((await invite({ ouIds: [722] })).statusCode).toBe(200);
    const id = await caseId();
    const s = await register('ravi@acmechem.example', { gst: [{ regType: 'Registered', gstin: gst('27', PAN), addressLine1: 'Plot 5, MIDC', city: 'Taloja', stateCode: '27', pin: '410208' }] });
    // live checks: a wrong PAN typed shows a FAIL before anything is saved
    const pv = (await post('/api/supplier/preview', s, { d: { pan: 'ABC' } })).json();
    expect(pv.checks.find((c: any) => c.area === 'PAN' && c.check === 'Format').result).toBe('FAIL');
    expect((await post('/api/supplier/preview', s, { d: {}, gst: [{ regType: 'Registered', gstin: '27ZZZZZ0000Z1Z0', stateCode: '27' }] })).json()
      .checks.some((c: any) => c.area === 'GST site 1' && c.result === 'FAIL')).toBe(true);
    expect((await post('/api/supplier/submit', s)).json().status).toBe('SUBMITTED');
    // 194Q only
    expect((await dkFill(id, fin2, { tdsList: [], goods194q: true })).json().block).toBe('');
    // nothing chosen
    expect((await dkFill(id, fin2, { tdsList: [], goods194q: false, plainSite: false })).json().block).toMatch(/Choose the Oracle sites/);
    // 194Q + plain site: reason needed
    expect((await dkFill(id, fin2, { tdsList: [], goods194q: true, plainSite: true })).json().block).toMatch(/reason/);
    // two taxes of one section are refused; two different sections are fine
    expect((await dkFill(id, fin2, { tdsList: ['Sec. 194(C)-Company - Contractors @ 2%', 'Sec. 194(C)-Company - Advertising/Sub Cont @ 2%'] })).statusCode).toBe(400);
    expect((await dkFill(id, fin2, { tdsList: ['Sec. 194(C)-Company - Contractors @ 2%', 'Sec. 194(J)-Company - Prof. Fees @ 10%'], goods194q: true, plainSite: true, plainReason: 'Reimbursements only' })).json().block).toBe('');
    expect((await post(`/api/suppliers/cases/${id}/approve`, fin2)).json().status).toBe('APPROVED');
    const v = (await get(`/api/suppliers/cases/${id}`, md)).json();
    expect(v.oracleSites.map((x: any) => x.tdsSection ?? 'none').sort()).toEqual(['SEC. 194(Q)', 'Sec. 194(C)', 'Sec. 194(J)', 'none']);
  });
});

