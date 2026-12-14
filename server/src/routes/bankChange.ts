// Bank change after activation (FSD A6, Solution Design "Bank change after activation", TC-OB-05; prototype
// "Bank change requests"): request from the supplier admin with a cancelled cheque / bank letter → penny-drop by
// DK's bank → callback to a known contact (not the one in the request) → approval by a different Finance user
// (checker) → Oracle: new account at priority 1, old site assignment end-dated, payment hold on every site
// (XXDK_AP_PORTAL_PKG.change_site_bank / hold_site) → the first payment run is held until Finance releases it.
import { apContact } from '../lib/mailText.js';
import { ouName, ouNames } from '../lib/ou.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pool, settingNum, tx, type Q } from '../db.js';
import { audit } from '../lib/audit.js';
import { sendMail } from '../lib/mail.js';
import { requireUser } from '../lib/auth.js';
import { oracle, oracleConfigured } from '../lib/oracle.js';
import { IFSC_RE, accountHash, bankChecks, decrypt, encrypt, maskAcct } from '../lib/kyc.js';
import { branchKnown } from '../lib/onboarding.js';

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

async function supplierEmails(db: Q, caseId: number): Promise<string[]> {
  const k = (await db.query('SELECT contact_email, data FROM supplier_case WHERE id=$1', [caseId])).rows[0];
  const d = k?.data ?? {};
  return [...new Set([k?.contact_email, d.cemail, d.email2, d.email3, d.email4].filter(Boolean).map((x: string) => x.toLowerCase()))];
}

/** Oracle part: every site of the supplier gets the new account and a payment hold. */
async function oracleChange(db: Q, b: any): Promise<{ ok: boolean; message: string }> {
  if (!oracleConfigured()) return { ok: false, message: 'Oracle is not connected on this server' };
  const ora = await oracle();
  if (!ora.call) return { ok: false, message: 'Oracle connection cannot run the package' };
  const sites = (await db.query(`SELECT vendor_site_id, site_code, org_id FROM supplier_oracle_site WHERE case_id=$1 AND vendor_site_id IS NOT NULL ORDER BY id`, [b.case_id])).rows;
  if (!sites.length) return { ok: false, message: 'The supplier has no Oracle site yet' };
  const msgs: string[] = [];
  for (const s of sites) {
    const r = await ora.call(`BEGIN apps.xxdk_ap_portal_pkg.change_site_bank(p_portal_ref => :portal_ref, p_vendor_site_id => :vendor_site_id, p_ifsc => :ifsc,
        p_account_num => :account_num, p_holder_name => :holder_name, p_ext_bank_account_id => :ext_bank_account_id, p_status => :status, p_message => :message); END;`,
      { portal_ref: b.former_ref || b.ref, vendor_site_id: Number(s.vendor_site_id), ifsc: b.ifsc, account_num: decrypt(b.account_enc), holder_name: b.holder_name }, ['ext_bank_account_id', 'status', 'message']);
    if (r.status !== 'S') return { ok: false, message: `${s.site_code} (${ouName(s.org_id)}): ${r.message}${msgs.length ? ` – done before: ${msgs.join('; ')}` : ''}` };
    await db.query('UPDATE supplier_oracle_site SET ext_bank_account_id=$2 WHERE vendor_site_id=$1', [s.vendor_site_id, Number(r.ext_bank_account_id)]);
    const h = await ora.call(`BEGIN apps.xxdk_ap_portal_pkg.hold_site(p_portal_ref => :portal_ref, p_vendor_site_id => :vendor_site_id, p_reason => :reason, p_status => :status, p_message => :message); END;`,
      { portal_ref: b.former_ref || b.ref, vendor_site_id: Number(s.vendor_site_id), reason: `Bank change ${b.ref}: first payment run held for Finance release` }, ['status', 'message']);
    if (h.status !== 'S') return { ok: false, message: `${s.site_code}: bank changed, hold failed: ${h.message}` };
    msgs.push(`${s.site_code} (${ouName(s.org_id)}) ${r.message}; hold set`);
  }
  return { ok: true, message: msgs.join('; ') };
}

export default async function bankChangeRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ------------------------------------------------------------ supplier admin raises the request
  const reqBody = z.object({
    acct: z.string().trim().regex(/^[0-9]{9,18}$/, 'Account number must be 9 to 18 digits'), acct2: z.string().trim(),
    ifsc: z.string().trim().toUpperCase().regex(IFSC_RE, 'IFSC must be 4 letters, 0, then 6 characters'),
    holderName: z.string().trim().min(3, 'Name on bank account is mandatory').max(240), acctType: z.enum(['Current', 'Savings', 'Cash credit']),
    reason: z.string().trim().min(3, 'Give the reason for the change').max(500),
    letter: z.object({ fileName: z.string().trim().min(1).max(200), mime: z.enum(['application/pdf', 'image/jpeg', 'image/png']), base64: z.string().min(10) }),
  });
  app.post('/api/supplier/bank-change', { preHandler: requireUser('SUPPLIER'), bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const k = (await pool.query('SELECT * FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0];
    if (!k || k.status !== 'ACTIVE' && !k.change_kind) return reply.code(400).send({ error: 'Available after your registration is active' });
    const p = reqBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues.map(i => i.message).join('; ') });
    const d = p.data;
    if (d.acct !== d.acct2) return reply.code(400).send({ error: 'Account numbers do not match' });
    if ((await pool.query(`SELECT 1 FROM bank_change WHERE case_id=$1 AND status='OPEN'`, [k.id])).rowCount) return reply.code(409).send({ error: 'A bank change request is already open' });
    const buf = Buffer.from(d.letter.base64, 'base64');
    const max = await settingNum(pool, 'supplier_doc_max_mb');
    if (buf.length > max * 1024 * 1024) return reply.code(400).send({ error: `The file is larger than ${max} MB` });
    const magic = buf.subarray(0, 4).toString('hex');
    if (!(d.letter.mime === 'application/pdf' ? magic === '25504446' : d.letter.mime === 'image/png' ? magic === '89504e47' : magic.startsWith('ffd8ff')))
      return reply.code(400).send({ error: 'The file content is not a real PDF / JPG / PNG' });
    const hash = accountHash(d.acct);
    const br = await branchKnown(d.ifsc);
    const checks = bankChecks({ domestic: true, ifsc: d.ifsc, account: d.acct, account2: d.acct2, holderName: d.holderName, hasCheque: true }, k.data?.legalName ?? k.legal_name, br.known, 'Bank change');
    // same account on another supplier: portal and Oracle (V12, READ-ONLY) – possible fraud (TC-OB-04d, OB7)
    const portal = (await pool.query(`SELECT c.portal_ref FROM supplier_bank b JOIN supplier_case c ON c.id=b.case_id WHERE b.account_hash=$1 AND c.id<>$2 LIMIT 1`, [hash, k.id])).rows[0];
    let oraDup: string | null = null;
    if (oracleConfigured()) try {
      const r = await (await oracle()).select(`SELECT vendor_id FROM apps.xxdk_ap_portal_sup_bank_v WHERE account_hash = :h AND vendor_id <> :v AND ROWNUM = 1`, { h: hash, v: Number(k.vendor_id ?? -1) });
      if (r.length) oraDup = 'another Oracle supplier';
    } catch (e) { checks.push({ area: 'Bank change', check: 'Duplicate account', result: 'WARN', message: `Oracle check could not run: ${(e as Error).message.slice(0, 150)}`, owner: 'Finance' }); }
    if (portal || oraDup) checks.push({ area: 'Bank change', check: 'Duplicate account', result: 'FAIL', message: `Account already on ${portal ? `portal request ${portal.portal_ref}` : oraDup}: possible fraud, Finance to investigate.`, owner: 'Finance' });
    else checks.push({ area: 'Bank change', check: 'Duplicate account', result: 'PASS', message: 'Account + IFSC not on another supplier.', owner: 'Finance' });
    const old = (await pool.query('SELECT account_last4 FROM supplier_bank WHERE case_id=$1 ORDER BY id LIMIT 1', [k.id])).rows[0];
    const id = await tx(async c => {
      const doc = await c.query(`INSERT INTO supplier_doc(case_id, kind, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,'BANK_LETTER',$2,$3,$4,$5,$6,$7) RETURNING id`,
        [k.id, d.letter.fileName, d.letter.mime, buf.length, createHash('sha256').update(buf).digest('hex'), buf, me(req)]);
      const r = await c.query(`INSERT INTO bank_change(case_id, requested_by, reason, ifsc, bank_name, branch_name, holder_name, account_type, account_last4, account_hash, account_enc, old_account, letter_doc_id, checks)
                               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [k.id, me(req), d.reason, d.ifsc, br.bank ?? null, br.branch ?? null, d.holderName, d.acctType, d.acct.slice(-4), hash, encrypt(d.acct),
         old ? maskAcct(old.account_last4) : null, doc.rows[0].id, JSON.stringify(checks)]);
      const bid = Number(r.rows[0].id);
      await c.query(`UPDATE bank_change SET ref = next_ref('BC') WHERE id=$1 AND ref IS NULL`, [bid]);
      const ref = (await c.query('SELECT ref FROM bank_change WHERE id=$1', [bid])).rows[0]?.ref ?? bid;
      await audit(c, { actorId: me(req), action: 'BANK_CHANGE_REQUESTED', entity: 'supplier_case', entityKey: String(k.id),
                       newValue: { request: bid, account: maskAcct(d.acct.slice(-4)), ifsc: d.ifsc, reason: d.reason }, ip: req.ip });
      for (const to of await supplierEmails(c, Number(k.id)))
        await sendMail(c, to, 'Dorf Ketal: bank account change requested',
          `A change of your bank account with Dorf Ketal to ${maskAcct(d.acct.slice(-4))} (IFSC ${d.ifsc}) was requested on the Supplier Portal (request ${ref}). The first payment after the change is held until Finance releases it.\nIf you did not ask for this, tell ${await apContact(c, (await c.query('SELECT DISTINCT org_id FROM supplier_oracle_site WHERE case_id=$1', [k.id])).rows.map(r => Number(r.org_id)))} at once.`);   // v48d (4.19 E25: call-back not announced; AP contact of the unit)
      return bid;
    });
    return { ok: true, id };
  });

  // ------------------------------------------------------------ Finance page
  app.get('/api/bank-changes', { preHandler: requireUser('AP_FINANCE') }, async () => {
    const rows = (await pool.query(
      `SELECT b.*, c.legal_name, c.supplier_number, c.data->>'legalName' AS reg_name, ru.full_name AS requested_by_name, ru.login_id AS requested_by_login,
              pu.full_name AS penny_by_name, cu.full_name AS callback_by_name, au.full_name AS approved_by_name, xu.full_name AS released_by_name, d.file_name AS letter_name
         FROM bank_change b JOIN supplier_case c ON c.id=b.case_id JOIN app_user ru ON ru.id=b.requested_by
         LEFT JOIN app_user pu ON pu.id=b.penny_by LEFT JOIN app_user cu ON cu.id=b.callback_by LEFT JOIN app_user au ON au.id=b.approved_by
         LEFT JOIN app_user xu ON xu.id=b.released_by LEFT JOIN supplier_doc d ON d.id=b.letter_doc_id
        ORDER BY b.status='OPEN' DESC, b.id DESC LIMIT 200`)).rows;
    const out = [];
    for (const r of rows) out.push({ ...r, id: Number(r.id), account_enc: undefined, account_hash: undefined, supplier: r.reg_name || r.legal_name,
      newAccount: maskAcct(r.account_last4), contacts: (await supplierEmails(pool, Number(r.case_id))).filter(e => e !== String(r.requested_by_login).toLowerCase()) });
    return out;
  });

  const note = z.object({ note: z.string().trim().min(3, 'Write what was done').max(1000), contact: z.string().trim().max(200).optional() });
  const act = (path: string, fn: (c: Q, b: any, n: z.infer<typeof note>, req: FastifyRequest) => Promise<void>) =>
    app.post(`/api/bank-changes/:id/${path}`, { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
      const p = note.safeParse(req.body ?? {});
      if (!p.success) return reply.code(400).send({ error: p.error.issues.map(i => i.message).join('; ') });
      const id = Number((req.params as { id: string }).id);
      const r = await tx(async c => {
        const b = (await c.query('SELECT * FROM bank_change WHERE id=$1 FOR UPDATE', [id])).rows[0];
        if (!b) throw err(404, 'Not found');
        if (b.status !== 'OPEN' && path !== 'release') throw err(400, 'The request is closed');
        await fn(c, b, p.data, req);
        await audit(c, { actorId: me(req), action: `BANK_CHANGE_${path.toUpperCase().replace(/-/g, '_')}`, entity: 'supplier_case', entityKey: String(b.case_id),
                         newValue: { request: b.ref, note: p.data.note, contact: p.data.contact }, ip: req.ip });
        return (await c.query('SELECT status, oracle_status, oracle_message, hold_status FROM bank_change WHERE id=$1', [id])).rows[0];
      });
      return { ok: true, ...r };
    });

  act('penny', async (c, b, n, req) => {
    if (b.penny_at) throw err(400, 'Penny-drop already recorded');
    await c.query('UPDATE bank_change SET penny_by=$2, penny_at=now(), penny_note=$3 WHERE id=$1', [b.id, me(req), n.note]);
  });
  act('callback', async (c, b, n, req) => {
    if (!b.penny_at) throw err(400, 'Penny-drop first');
    if (b.callback_at) throw err(400, 'Callback already recorded');
    if (!n.contact || n.contact.length < 3) throw err(400, 'Name the known contact you called (not the one who made the request)');
    const reqBy = (await c.query('SELECT login_id, full_name FROM app_user WHERE id=$1', [b.requested_by])).rows[0];
    if ([reqBy.login_id, reqBy.full_name].map((x: string) => x.toLowerCase()).some(x => n.contact!.toLowerCase().includes(x)))
      throw err(400, 'Call a known contact other than the one who made the request');
    await c.query('UPDATE bank_change SET callback_by=$2, callback_at=now(), callback_note=$3, callback_contact=$4 WHERE id=$1', [b.id, me(req), n.note, n.contact]);
  });
  act('approve', async (c, b, _n, req) => {
    if (!b.callback_at) throw err(400, 'Penny-drop and callback first');
    if (b.approved_at) throw err(400, 'Already approved');
    if ([b.callback_by, b.penny_by].map(Number).includes(me(req))) throw err(403, 'You did the penny-drop or the callback: a different Finance user approves (checker)');
    if ((b.checks ?? []).some((x: any) => x.result === 'FAIL')) throw err(400, `A check failed: ${(b.checks as any[]).filter(x => x.result === 'FAIL').map(x => x.message).join(' | ')} Reject the request.`);
    await c.query('UPDATE bank_change SET approved_by=$2, approved_at=now() WHERE id=$1', [b.id, me(req)]);
    const o = await oracleChange(c, b);
    await c.query(`UPDATE bank_change SET oracle_status=$2, oracle_message=$3, hold_status=CASE WHEN $2='DONE' THEN 'HELD' ELSE hold_status END WHERE id=$1`, [b.id, o.ok ? 'DONE' : 'ERROR', o.message]);
    if (o.ok) {
      // the portal's own copy of the account follows Oracle
      await c.query(`UPDATE supplier_bank SET ifsc=$2, holder_name=$3, account_type=$4, account_last4=$5, account_hash=$6, account_enc=$7, bank_name=$8, branch_name=$9
                      WHERE case_id=$1`, [b.case_id, b.ifsc, b.holder_name, b.account_type, b.account_last4, b.account_hash, b.account_enc, b.bank_name, b.branch_name]);
      for (const to of await supplierEmails(c, Number(b.case_id)))
        await sendMail(c, to, 'Dorf Ketal: bank account changed', `Your bank account with Dorf Ketal is now ${maskAcct(b.account_last4)} (IFSC ${b.ifsc}) approved (request ${b.ref}). The first payment after the change is released once Dorf Ketal Finance confirms it.`);
    }
  });
  act('oracle-retry', async (c, b) => {
    if (!b.approved_at || b.oracle_status === 'DONE') throw err(400, 'Nothing to retry');
    const o = await oracleChange(c, b);
    await c.query(`UPDATE bank_change SET oracle_status=$2, oracle_message=$3, hold_status=CASE WHEN $2='DONE' THEN 'HELD' ELSE hold_status END WHERE id=$1`, [b.id, o.ok ? 'DONE' : 'ERROR', o.message]);
  });
  act('release', async (c, b, _n, req) => {
    if (b.hold_status !== 'HELD') throw err(400, 'No payment hold to release');
    if (!oracleConfigured()) throw err(409, 'Oracle is not connected on this server');
    const ora = await oracle();
    const sites = (await c.query(`SELECT vendor_site_id, site_code FROM supplier_oracle_site WHERE case_id=$1 AND vendor_site_id IS NOT NULL`, [b.case_id])).rows;
    for (const s of sites) {
      const r = await ora.call!(`BEGIN apps.xxdk_ap_portal_pkg.release_site(p_portal_ref => :portal_ref, p_vendor_site_id => :vendor_site_id, p_status => :status, p_message => :message); END;`,
        { portal_ref: b.former_ref || b.ref, vendor_site_id: Number(s.vendor_site_id) }, ['status', 'message']);
      if (r.status !== 'S') throw err(502, `${s.site_code}: ${r.message}`);
    }
    await c.query(`UPDATE bank_change SET hold_status='RELEASED', released_by=$2, released_at=now(), status='DONE' WHERE id=$1`, [b.id, me(req)]);
  });
  act('reject', async (c, b, n) => {
    if (b.oracle_status === 'DONE') throw err(400, 'Oracle is already changed: release the hold instead');
    await c.query(`UPDATE bank_change SET status='REJECTED', reject_reason=$2 WHERE id=$1`, [b.id, n.note]);
    for (const to of await supplierEmails(c, Number(b.case_id)))
      await sendMail(c, to, `Dorf Ketal: bank account change not accepted (${b.ref})`, `The change of your bank account to ${maskAcct(b.account_last4)} (request ${b.ref}) was not accepted: ${n.note}`);
  });
}
