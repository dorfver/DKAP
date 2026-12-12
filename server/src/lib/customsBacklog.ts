// v48b (Decision Log 4.12, Mitesh 11-Dec 21:32): the past ICEGATE mails (thousands; too many for an Outlook macro) are copied by
// Mitesh into a folder of the portal mailbox (setting customs_master.backlogFolder, "ICEGATE backlog" - not the Inbox). An Admin
// starts this one-time job; it reads the folder page by page through the same Graph access as the e-mail intake (no new
// permission), keeps every PDF attachment once (sha256) and leaves the mails where they are. The reader decides what is a BOE /
// SB: anything else in the folder ends under Not readable. A stopped or failed run goes on from where it stopped.
import type { Q } from '../db.js';
import { audit } from './audit.js';
import { customsCfg, storeFile } from './customs.js';
import { graph, graphConfigured, token, usableAttachments } from './mailIntake.js';
import { config } from '../config.js';

type Fetch = typeof fetch;

export async function startBacklog(db: Q, actorId: number, folder?: string): Promise<number> {
  if (!graphConfigured()) throw new Error('The portal mailbox is not set up on this server (GRAPH_* / INTAKE_MAILBOX)');
  if ((await db.query(`SELECT 1 FROM customs_backlog_run WHERE status='RUNNING'`)).rowCount) throw new Error('A backlog run is already running');
  const f = (folder ?? '').trim() || (await customsCfg(db)).backlogFolder;
  const id = Number((await db.query(`INSERT INTO customs_backlog_run(folder, started_by) VALUES ($1,$2) RETURNING id`, [f, actorId])).rows[0].id);
  await audit(db, { actorId, action: 'CUSTOMS_BACKLOG_STARTED', entity: 'customs_backlog_run', entityKey: String(id), newValue: { folder: f, mailbox: config.graph.mailbox } });
  return id;
}

export async function stopBacklog(db: Q, actorId: number): Promise<void> {
  const r = (await db.query(`UPDATE customs_backlog_run SET status='STOPPED', finished_at=now() WHERE status='RUNNING' RETURNING id`)).rows[0];
  if (r) await audit(db, { actorId, action: 'CUSTOMS_BACKLOG_STOPPED', entity: 'customs_backlog_run', entityKey: String(r.id) });
}

/** Resume a stopped / failed run from its saved page. */
export async function resumeBacklog(db: Q, actorId: number, runId: number): Promise<void> {
  if ((await db.query(`SELECT 1 FROM customs_backlog_run WHERE status='RUNNING'`)).rowCount) throw new Error('A backlog run is already running');
  const r = (await db.query(`UPDATE customs_backlog_run SET status='RUNNING', finished_at=NULL, error=NULL WHERE id=$1 AND status IN ('STOPPED','FAILED') RETURNING id`, [runId])).rows[0];
  if (!r) throw new Error('Only a stopped or failed run can be resumed');
  await audit(db, { actorId, action: 'CUSTOMS_BACKLOG_RESUMED', entity: 'customs_backlog_run', entityKey: String(runId) });
}

async function findFolder(g: ReturnType<typeof graph>, name: string): Promise<string | null> {
  const q = `$filter=${encodeURIComponent(`displayName eq '${name.replace(/'/g, "''")}'`)}&$select=id,displayName`;
  const top = await g(`/mailFolders?${q}`);
  if (top.value?.[0]?.id) return top.value[0].id;
  const sub = await g(`/mailFolders/inbox/childFolders?${q}`);           // also under the Inbox
  return sub.value?.[0]?.id ?? null;
}

/** One page of the running backlog run (clock, every minute). Returns the mails read. */
export async function backlogTick(db: Q, fetchImpl?: Fetch, pageSize = 25): Promise<number> {
  const run = (await db.query(`SELECT * FROM customs_backlog_run WHERE status='RUNNING' ORDER BY id LIMIT 1`)).rows[0];
  if (!run || !graphConfigured()) return 0;
  const f = fetchImpl ?? fetch;
  try {
    const g = graph(f, await token(f));
    let page = run.next_link as string | null;
    if (!page) {
      if (run.mails > 0) { await db.query(`UPDATE customs_backlog_run SET status='DONE', finished_at=now() WHERE id=$1`, [run.id]); return 0; }
      const fid = await findFolder(g, run.folder);
      if (!fid) throw new Error(`Folder "${run.folder}" not found in ${config.graph.mailbox}: create it (not inside another folder) and copy the ICEGATE mails into it`);
      page = `/mailFolders/${encodeURIComponent(fid)}/messages?$top=${pageSize}&$orderby=receivedDateTime asc&$select=id,internetMessageId,subject,from,receivedDateTime,hasAttachments`;
    }
    const maxMb = Number((await db.query(`SELECT value FROM setting WHERE key='supplier_doc_max_mb'`)).rows[0]?.value ?? 20) || 20;
    const list = await g(page);
    let mails = 0, files = 0, fresh = 0;
    for (const m of list.value ?? []) {
      mails++;
      if (m.hasAttachments === false) continue;
      const a = await g(`/messages/${encodeURIComponent(m.id)}/attachments`);
      for (const x of usableAttachments(a.value ?? [], Math.max(maxMb, 25)).filter(x => x.mime === 'application/pdf')) {
        const r = await storeFile(db, { name: x.name, bytes: x.bytes, source: 'BACKLOG', mailFrom: m.from?.emailAddress?.address ?? null, mailSubject: m.subject ?? null,
          mailId: String(m.internetMessageId || m.id), receivedAt: m.receivedDateTime ?? null });
        files++; if (r.isNew) fresh++;
      }
    }
    const next = list['@odata.nextLink'] ?? null;
    await db.query(`UPDATE customs_backlog_run SET mails=mails+$2, files=files+$3, new_files=new_files+$4, next_link=$5,
                      status=CASE WHEN $5::text IS NULL THEN 'DONE' ELSE status END, finished_at=CASE WHEN $5::text IS NULL THEN now() END WHERE id=$1`,
      [run.id, mails, files, fresh, next]);
    if (!next) await audit(db, { actorId: null, action: 'CUSTOMS_BACKLOG_DONE', entity: 'customs_backlog_run', entityKey: String(run.id),
      newValue: { mails: run.mails + mails, files: run.files + files, newFiles: run.new_files + fresh } });
    return mails;
  } catch (e: any) {
    await db.query(`UPDATE customs_backlog_run SET status='FAILED', error=$2, finished_at=now() WHERE id=$1`, [run.id, String(e.message ?? e).slice(0, 500)]);
    return 0;
  }
}
