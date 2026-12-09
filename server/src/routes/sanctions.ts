// Sanction screening page (prototype "Sanction screening", D34) and the CFO step for a true match.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool, tx, type Q } from '../db.js';
import { audit } from '../lib/audit.js';
import { requireUser } from '../lib/auth.js';
import { maskGstin, maskPan, normName } from '../lib/kyc.js';
import { oracle, oracleConfigured } from '../lib/oracle.js';
import { caseSanction, downloadAll, downloadList, listsStale, mailRole, weeklyRescreen } from '../lib/sanctions.js';

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/** Payment hold on every Oracle site of the subject (AP_VENDOR_PUB_PKG.UPDATE_VENDOR_SITE via the package, 2.16). */
async function holdSites(db: Q, subject: string, hold: boolean, reason: string): Promise<{ status: string; message: string }> {
  if (!oracleConfigured()) return { status: 'FAILED', message: 'Oracle not connected: Master Data puts the sites on hold by hand' };
  const ora = await oracle();
  if (!ora.call) return { status: 'FAILED', message: 'Oracle connection cannot run the package' };
  let siteIds: number[] = [], ref = subject.replace(':', '');
  if (subject.startsWith('CASE:')) {
    const id = Number(subject.slice(5));
    siteIds = (await db.query(`SELECT vendor_site_id FROM supplier_oracle_site WHERE case_id=$1 AND vendor_site_id IS NOT NULL`, [id])).rows.map(r => Number(r.vendor_site_id));
    ref = (await db.query('SELECT portal_ref FROM supplier_case WHERE id=$1', [id])).rows[0]?.portal_ref ?? ref;
  } else {
    siteIds = (await ora.select(`SELECT vendor_site_id FROM apps.xxdk_ap_portal_sup_v WHERE vendor_id = :v AND (inactive_date IS NULL OR inactive_date > SYSDATE)`,
      { v: Number(subject.slice(7)) })).map(r => Number(r.vendor_site_id));
  }
  if (!siteIds.length) return { status: hold ? 'HELD' : 'RELEASED', message: 'No Oracle site yet' };
  const msgs: string[] = []; let ok = true;
  for (const s of siteIds) {
    const r = hold
      ? await ora.call(`BEGIN apps.xxdk_ap_portal_pkg.hold_site(p_portal_ref => :portal_ref, p_vendor_site_id => :vendor_site_id, p_reason => :reason, p_status => :status, p_message => :message); END;`,
          { portal_ref: ref, vendor_site_id: s, reason }, ['status', 'message'])
      : await ora.call(`BEGIN apps.xxdk_ap_portal_pkg.release_site(p_portal_ref => :portal_ref, p_vendor_site_id => :vendor_site_id, p_status => :status, p_message => :message); END;`,
          { portal_ref: ref, vendor_site_id: s }, ['status', 'message']);
    if (r.status !== 'S') ok = false;
    msgs.push(`site ${s}: ${r.message}`);
  }
  return { status: ok ? (hold ? 'HELD' : 'RELEASED') : 'FAILED', message: msgs.join('; ').slice(0, 1500) };
}

export default async function sanctionRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  app.get('/api/sanctions', { preHandler: requireUser('AP_FINANCE', 'CFO') }, async (req) => {
    const { status = 'OPEN' } = req.query as Record<string, string>;
    const lists = (await pool.query(`SELECT code, name, source, manual, entries, last_ok_at, last_try_at, status, error FROM sanction_list ORDER BY sort`)).rows;
    const run = (await pool.query(`SELECT * FROM sanction_run WHERE kind='WEEKLY' ORDER BY id DESC LIMIT 1`)).rows[0] ?? null;
    const hits = (await pool.query(
      `SELECT h.*, h.ref AS hit_ref, du.full_name AS decided_by_name, cu.full_name AS cfo_name, c.portal_ref, c.invited_by, c.approved_by
         FROM sanction_hit h LEFT JOIN app_user du ON du.id=h.decided_by LEFT JOIN app_user cu ON cu.id=h.cfo_by
         LEFT JOIN supplier_case c ON h.subject = 'CASE:' || c.id
        WHERE ($1 = 'ALL' OR ($1 = 'OPEN' AND h.status IN ('POSSIBLE','AWAITING_CFO','TRUE_MATCH')) OR h.status = $1)
        ORDER BY h.status = 'POSSIBLE' DESC, h.created_at DESC LIMIT 300`, [status])).rows;
    const mha = (await pool.query(`SELECT e.id, e.name, e.kind, e.program, e.added_at, u.full_name AS added_by FROM sanction_entry e LEFT JOIN app_user u ON u.id=e.added_by
                                    WHERE e.list_code='MHA' ORDER BY e.name`)).rows;
    // v47h (3.75 point 5): the screening runs (weekly re-screens and daily downloads) and when the next re-screen is due
    const runs = (await pool.query(`SELECT id, kind, started_at, finished_at, screened, hits, detail FROM sanction_run WHERE kind IN ('WEEKLY','DOWNLOAD') ORDER BY id DESC LIMIT 60`)).rows
      .map(r => ({ ...r, id: Number(r.id) }));
    const cfg = Object.fromEntries((await pool.query(`SELECT key, value FROM setting WHERE key IN ('sanction_rescreen_day','sanction_download_hour')`)).rows.map(r => [r.key, Number(r.value)]));
    const day = Number.isFinite(cfg.sanction_rescreen_day) ? cfg.sanction_rescreen_day : 1, hour = Number.isFinite(cfg.sanction_download_hour) ? cfg.sanction_download_hour : 3;
    const ist = new Date(Date.now() + 330 * 60000);            // IST wall clock (the server works in IST, INSTALL.md)
    let add = (day - ist.getUTCDay() + 7) % 7; if (add === 0 && (ist.getUTCHours() >= hour || (run && Date.now() - new Date(run.started_at).getTime() < 20 * 3600e3))) add = 7;
    const nd = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + add));
    const nextRescreen = `${nd.toISOString().slice(0, 10)} after the ${String(hour).padStart(2, '0')}:00 download`;
    return { lists, run, runs, nextRescreen, rescreenDay: day, hits: hits.map(h => ({ ...h, id: Number(h.id), ref: h.portal_ref ?? h.subject.replace('VENDOR:', 'Oracle supplier id '),
      mine: [h.invited_by, h.approved_by].map(Number).includes(me(req)) })), mha, stale: await listsStale() };
  });

  // Everything known about both sides of a possible match, side by side (Mitesh 20-Nov: "to ensure I am not blocking
  // a wrong vendor"): what the list says about the listed party, and what DK holds about its supplier. READ-ONLY.
  app.get('/api/sanctions/hits/:id/details', { preHandler: requireUser('AP_FINANCE', 'CFO') }, async (req, reply) => {
    const h = (await pool.query('SELECT * FROM sanction_hit WHERE id=$1', [Number((req.params as { id: string }).id)])).rows[0];
    if (!h) return reply.code(404).send({ error: 'Not found' });
    const party = h.entry_ref ? (await pool.query('SELECT details FROM sanction_party WHERE list_code=$1 AND ref=$2', [h.list_code, h.entry_ref])).rows[0]?.details ?? null : null;
    const names = h.entry_ref ? (await pool.query(`SELECT DISTINCT name, kind FROM sanction_entry WHERE list_code=$1 AND ref=$2 ORDER BY name LIMIT 60`, [h.list_code, h.entry_ref])).rows : [];
    const list = (await pool.query('SELECT name, source, last_ok_at FROM sanction_list WHERE code=$1', [h.list_code])).rows[0];
    const link = h.entry_ref && h.list_code.startsWith('OFAC') ? `https://sanctionssearch.ofac.treas.gov/Details.aspx?id=${encodeURIComponent(h.entry_ref)}` : null;
    let supplier: Record<string, unknown> = { name: h.name };
    if (h.subject.startsWith('CASE:')) {
      const k = (await pool.query('SELECT * FROM supplier_case WHERE id=$1', [Number(h.subject.slice(5))])).rows[0];
      const sites = (await pool.query('SELECT reg_type, gstin, address_line1, address_line2, city, state_code, pin, country FROM supplier_site WHERE case_id=$1 ORDER BY id', [k?.id ?? 0])).rows;
      const d = k?.data ?? {};
      supplier = { source: 'Portal registration', request: k?.portal_ref, status: k?.status, supplierNumber: k?.supplier_number, legalName: d.legalName ?? k?.legal_name,
        tradeName: d.trade, constitution: d.constitution, domesticOrImport: d.domestic, country: d.country ?? 'IN', pan: maskPan(d.pan), cin: d.cin,
        business: d.business, purpose: d.purpose, contact: [d.first, d.last].filter(Boolean).join(' '), email: d.cemail ?? k?.contact_email,
        sites: sites.map(x => ({ gstin: maskGstin(x.gstin) || x.reg_type, address: [x.address_line1, x.address_line2, x.city, x.state_code, x.pin, x.country].filter(Boolean).join(', ') })) };
    } else if (oracleConfigured()) {
      try {
        const rows = await (await oracle()).select(`SELECT supplier_number, vendor_name, vendor_type_lookup_code, org_id, vendor_site_code, address_line1, city, state, zip, country, gstin, pan, inactive_date
                                                      FROM apps.xxdk_ap_portal_sup_v WHERE vendor_id = :v AND ROWNUM <= 50`, { v: Number(h.subject.slice(7)) });
        supplier = rows.length ? { source: 'Oracle (READ-ONLY, V11)', supplierNumber: rows[0].supplier_number, legalName: rows[0].vendor_name, supplierType: rows[0].vendor_type_lookup_code,
          pan: maskPan(rows.find(r => r.pan)?.pan),
          sites: rows.map(r => ({ ou: r.org_id, site: r.vendor_site_code, gstin: maskGstin(r.gstin), address: [r.address_line1, r.city, r.state, r.zip, r.country].filter(Boolean).join(', '), inactive: r.inactive_date })) }
          : { name: h.name, note: 'Supplier not found in Oracle any more' };
      } catch (e) { supplier = { name: h.name, note: `Oracle could not be read: ${(e as Error).message.slice(0, 200)}` }; }
    } else supplier = { name: h.name, note: 'Oracle is not connected on this server' };
    return { hit: { ...h, id: Number(h.id) }, list, entry: { name: h.entry_name, ref: h.entry_ref, program: h.program, names, details: party, link }, supplier };
  });

  const decide = z.object({ reason: z.string().trim().min(3, 'Give the reason').max(1000) });
  // Finance: false positive (whitelisted against that entry) or true match (goes to the CFO)
  for (const verdict of ['false-positive', 'true-match'] as const)
    app.post(`/api/sanctions/hits/:id/${verdict}`, { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
      const p = decide.safeParse(req.body);
      if (!p.success) return reply.code(400).send({ error: 'Give the reason' });
      const id = Number((req.params as { id: string }).id);
      return tx(async c => {
        const h = (await c.query('SELECT * FROM sanction_hit WHERE id=$1 FOR UPDATE', [id])).rows[0];
        if (!h) throw err(404, 'Not found');
        if (h.status !== 'POSSIBLE') throw err(400, 'Already decided');
        if (h.subject.startsWith('CASE:')) {
          const k = (await c.query('SELECT invited_by, approved_by FROM supplier_case WHERE id=$1', [Number(h.subject.slice(5))])).rows[0];
          if (k && [k.invited_by, k.approved_by].map(Number).includes(me(req))) throw err(403, 'You invited or approved this supplier: another Finance user decides its match');
        }
        const status = verdict === 'false-positive' ? 'FALSE_POSITIVE' : 'AWAITING_CFO';
        await c.query('UPDATE sanction_hit SET status=$2, reason=$3, decided_by=$4, decided_at=now() WHERE id=$1', [id, status, p.data.reason, me(req)]);
        await audit(c, { actorId: me(req), action: `SANCTION_${status}`, entity: 'sanction_hit', entityKey: String(id),
                         newValue: { subject: h.subject, name: h.name, list: h.list_code, entry: h.entry_name, score: h.score, reason: p.data.reason }, ip: req.ip });
        if (h.subject.startsWith('CASE:')) await caseSanction(c, Number(h.subject.slice(5)));
        if (status === 'AWAITING_CFO') await mailRole(c, 'CFO', `Sanction screening: CFO decision needed for ${h.name}`,
          `${req.user!.fullName} marked a TRUE MATCH and it needs your decision.\n\nSupplier: ${h.name}${h.country ? ` (${h.country})` : ''}\n` +
          `List entry: ${h.entry_name} – ${h.list_code}${h.program ? `, ${h.program}` : ''}\nScore: ${h.score}\nReason given: ${p.data.reason}\n\n` +
          `If you confirm it, the supplier is blocked and all its Oracle sites are put on payment hold. If it is not a match, mark it so with a note.`);
        return { ok: true, status };
      });
    });

  // CFO: confirm a true match (block + Oracle payment hold) or send it back as not a match
  const cfo = z.object({ confirm: z.boolean(), note: z.string().trim().min(3, 'Give the reason').max(1000) });
  app.post('/api/sanctions/hits/:id/cfo', { preHandler: requireUser('CFO') }, async (req, reply) => {
    const p = cfo.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Give the reason' });
    const id = Number((req.params as { id: string }).id);
    const h = (await pool.query('SELECT * FROM sanction_hit WHERE id=$1', [id])).rows[0];
    if (!h) return reply.code(404).send({ error: 'Not found' });
    if (h.status !== 'AWAITING_CFO') return reply.code(400).send({ error: 'Not waiting for the CFO' });
    if (Number(h.decided_by) === me(req)) return reply.code(403).send({ error: 'You marked this match; the CFO decision must come from another person' });
    let hold = { status: null as string | null, message: null as string | null };
    if (p.data.confirm) {
      hold = await holdSites(pool, h.subject, true, `Sanction match ${h.list_code}: ${String(h.entry_name).slice(0, 120)}`);
      if (h.subject.startsWith('CASE:')) {
        const cid = Number(h.subject.slice(5));
        const k = (await pool.query('SELECT status, app_user_id FROM supplier_case WHERE id=$1', [cid])).rows[0];
        if (k && k.status !== 'ACTIVE') await pool.query(`UPDATE supplier_case SET status='REJECTED', review_note=$2, updated_at=now() WHERE id=$1`, [cid, `Sanction true match confirmed by the CFO (${h.list_code})`]);
        if (k?.app_user_id) await pool.query(`UPDATE app_user SET status='DISABLED', disabled_reason='Sanction match' WHERE id=$1`, [k.app_user_id]);
      }
    }
    await tx(async c => {
      await c.query(`UPDATE sanction_hit SET status=$2, cfo_by=$3, cfo_at=now(), cfo_note=$4, hold_status=$5, hold_message=$6 WHERE id=$1`,
        [id, p.data.confirm ? 'TRUE_MATCH' : 'FALSE_POSITIVE', me(req), p.data.note, hold.status, hold.message]);
      await audit(c, { actorId: me(req), action: p.data.confirm ? 'SANCTION_TRUE_MATCH' : 'SANCTION_CFO_NOT_A_MATCH', entity: 'sanction_hit', entityKey: String(id),
                       newValue: { subject: h.subject, note: p.data.note, hold }, ip: req.ip });
      if (h.subject.startsWith('CASE:')) await caseSanction(c, Number(h.subject.slice(5)));
    });
    await mailRole(pool, 'AP_FINANCE', `Sanction screening: CFO ${p.data.confirm ? 'confirmed a true match' : 'found no match'} for ${h.name}`,
      `${req.user!.fullName} (CFO) ${p.data.confirm ? 'confirmed the TRUE MATCH' : 'decided it is NOT a match'} for ${h.name} against ${h.entry_name} (${h.list_code}).\nNote: ${p.data.note}` +
      (p.data.confirm ? `\nOracle payment hold: ${hold.status ?? '—'}${hold.message ? ` (${hold.message.slice(0, 300)})` : ''}` +
        (hold.status === 'FAILED' ? '\nThe hold could not be set by the portal: Master Data puts the sites on hold in Oracle by hand today.' : '') : ''));
    return { ok: true, hold };
  });

  // CFO lifts a block (D34: unblocking also needs the CFO)
  app.post('/api/sanctions/hits/:id/lift', { preHandler: requireUser('CFO') }, async (req, reply) => {
    const p = decide.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Give the reason' });
    const id = Number((req.params as { id: string }).id);
    const h = (await pool.query('SELECT * FROM sanction_hit WHERE id=$1', [id])).rows[0];
    if (!h || h.status !== 'TRUE_MATCH') return reply.code(400).send({ error: 'Only a confirmed match can be lifted' });
    const rel = await holdSites(pool, h.subject, false, '');
    await pool.query(`UPDATE sanction_hit SET status='FALSE_POSITIVE', cfo_note=cfo_note || ' | Lifted: ' || $2, hold_status=$3, hold_message=$4 WHERE id=$1`, [id, p.data.reason, rel.status, rel.message]);
    await audit(pool, { actorId: me(req), action: 'SANCTION_LIFTED', entity: 'sanction_hit', entityKey: String(id), newValue: { reason: p.data.reason, release: rel }, ip: req.ip });
    if (h.subject.startsWith('CASE:')) await caseSanction(pool, Number(h.subject.slice(5)));
    await mailRole(pool, 'AP_FINANCE', `Sanction screening: block lifted for ${h.name}`,
      `${req.user!.fullName} (CFO) lifted the sanction block on ${h.name}. Reason: ${p.data.reason}\nOracle hold release: ${rel.status}${rel.message ? ` (${rel.message.slice(0, 300)})` : ''}`);
    return { ok: true, release: rel };
  });

  // India MHA (UAPA): Finance keeps the list from the MHA page (no data file)
  const mhaBody = z.object({ name: z.string().trim().min(3).max(300), kind: z.enum(['Entity', 'Individual']), program: z.string().trim().max(200).optional() });
  app.post('/api/sanctions/mha', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const p = mhaBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Name (3+ characters) and type are mandatory' });
    const r = await pool.query(`INSERT INTO sanction_entry(list_code, name, norm, kind, program, added_by) VALUES ('MHA',$1,$2,$3,$4,$5) RETURNING id`,
      [p.data.name, normName(p.data.name), p.data.kind, p.data.program ?? 'UAPA', me(req)]);
    await pool.query(`UPDATE sanction_list SET entries=(SELECT count(*) FROM sanction_entry WHERE list_code='MHA'), last_ok_at=now(), status='OK' WHERE code='MHA'`);
    await audit(pool, { actorId: me(req), action: 'SANCTION_MHA_ADDED', entity: 'sanction_entry', entityKey: String(r.rows[0].id), newValue: p.data, ip: req.ip });
    return { ok: true };
  });
  app.delete('/api/sanctions/mha/:id', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const r = await pool.query(`DELETE FROM sanction_entry WHERE id=$1 AND list_code='MHA' RETURNING name`, [Number((req.params as { id: string }).id)]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Not found' });
    await pool.query(`UPDATE sanction_list SET entries=(SELECT count(*) FROM sanction_entry WHERE list_code='MHA'), last_ok_at=now() WHERE code='MHA'`);
    await audit(pool, { actorId: me(req), action: 'SANCTION_MHA_REMOVED', entity: 'sanction_entry', entityKey: (req.params as { id: string }).id, oldValue: r.rows[0], ip: req.ip });
    return { ok: true };
  });

  // download now / re-screen now (DK IT and Finance; also run by the scheduler)
  app.post('/api/sanctions/download', { preHandler: requireUser('AP_FINANCE', 'ADMIN') }, async (req) => {
    const code = (req.body as { code?: string } | undefined)?.code;
    const res = code ? { [code]: await downloadList(code) } : await downloadAll();
    await audit(pool, { actorId: me(req), action: 'SANCTION_DOWNLOAD', entity: 'sanction_list', entityKey: code ?? 'ALL', newValue: res, ip: req.ip });
    return res;
  });
  // v46d (Mitesh 30-Nov point 9): the re-screen runs on the server in the background; the page shows "running since" and the result
  app.post('/api/sanctions/rescreen', { preHandler: requireUser('AP_FINANCE', 'ADMIN') }, async (req) => {
    const busy = (await pool.query(`SELECT started_at FROM sanction_run WHERE kind='WEEKLY' AND finished_at IS NULL AND started_at > now() - interval '3 hours' ORDER BY id DESC LIMIT 1`)).rows[0];
    if (busy) return { running: true, startedAt: busy.started_at };
    await audit(pool, { actorId: me(req), action: 'SANCTION_RESCREEN', entity: 'sanction_run', entityKey: 'WEEKLY', newValue: { started: true }, ip: req.ip });
    void weeklyRescreen().catch(e => req.log.error(e, 'sanction re-screen failed'));
    return { started: true };
  });
}
