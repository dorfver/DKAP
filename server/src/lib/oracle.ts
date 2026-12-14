// Access to Oracle EBS as XXDK_PORTAL: SELECT on the XXDK_AP_PORTAL_* views, and (from v18) EXECUTE on
// APPS.XXDK_AP_PORTAL_PKG only - the package loads the open interfaces and calls the public APIs. The
// portal never writes to an Oracle table itself. Connection details come only from environment
// variables on the server (ORACLE_CONNECT / ORACLE_USER / ORACLE_PASSWORD); when the password is
// not set the Oracle features are switched off and the screens say so.
import oracledb from 'oracledb';
import { actorStore } from '../db.js';

// v48c1 (Decision Log 4.20, Mitesh 14-Dec 14:24): no Oracle call may hold the portal. A screen (inside a web request) waits at most
// 20 s for a free Oracle connection and 60 s for a SELECT (120 s for a package call); background jobs (the 15-minute copy, status,
// lists, PO copies) get 15 minutes per call. The connect itself gives up after 10 s (sqlnet.ora in the image). Node's background
// workers are 16 (UV_THREADPOOL_SIZE in the image), so waiting Oracle calls never block sign-out, passwords, files or DNS.
export const ORACLE_LIMITS = { queueMs: 20_000, requestSelectMs: 60_000, requestCallMs: 120_000, jobMs: 900_000 };
const inRequest = () => actorStore.getStore() !== undefined;
/** A long Oracle job started from a screen (Admin › Run now) runs with the background limits, not a screen's 60 s. */
export const asBackground = <T>(fn: () => Promise<T>): Promise<T> => actorStore.exit(fn);
/** Exported for the tests only. */
export async function connect(p: oracledb.Pool, kind: 'select' | 'call'): Promise<oracledb.Connection> {
  let c: oracledb.Connection;
  if (inRequest()) {
    let timer: NodeJS.Timeout | undefined;
    const got = p.getConnection();
    const late = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(Object.assign(
      new Error(`Oracle is not answering just now (no free connection within ${ORACLE_LIMITS.queueMs / 1000} s). The portal copy of Oracle data is shown where there is one; try the Oracle step again in a few minutes.`), { oracleBusy: true })), ORACLE_LIMITS.queueMs); });
    try { c = await Promise.race([got, late]); }
    catch (e) { got.then(x => x.close()).catch(() => undefined); throw e; }
    finally { clearTimeout(timer); }
    c.callTimeout = kind === 'call' ? ORACLE_LIMITS.requestCallMs : ORACLE_LIMITS.requestSelectMs;
  } else {
    c = await p.getConnection();
    c.callTimeout = ORACLE_LIMITS.jobMs;
  }
  return c;
}

export type Row = Record<string, any>;

/** What the sync jobs need from Oracle: run a SELECT and get rows with lower-case keys. */
export interface OracleSource {
  select(sql: string, binds?: Record<string, unknown>): Promise<Row[]>;
  /** Runs one XXDK_AP_PORTAL_PKG call. outs: names of OUT binds (strings, CLOB read as text). */
  call?(plsql: string, binds: Record<string, unknown>, outs: string[]): Promise<Record<string, any>>;
  /** v46g: column names and types of a query (for the portal copy's tables). */
  columns?(sql: string): Promise<{ name: string; type: 'number' | 'date' | 'text' | 'blob' }[]>;
}

export const oracleSettings = () => ({
  connectString: process.env.ORACLE_CONNECT ?? '172.25.25.112:1531/EBS_TEST',
  user: process.env.ORACLE_USER ?? 'XXDK_PORTAL',
  password: process.env.ORACLE_PASSWORD ?? '',
});

let override: OracleSource | null = null;
let pool: oracledb.Pool | null = null;

/** Thick mode (Oracle Instant Client) when the image has it: needed because the XXDK_PORTAL
 *  password on EBS uses the 10G verifier, which Thin mode rejects (NJS-116). */
export function initClient() {
  // v46a: PO attachment files (FND_LOBS through view V42) come back as Buffers
  oracledb.fetchAsBuffer = [oracledb.BLOB];
  const libDir = process.env.ORACLE_CLIENT_LIB_DIR;
  if (!libDir || process.env.ORACLE_THICK === 'false' || !oracledb.thin) return;
  // Linux: the libraries are found through ldconfig / LD_LIBRARY_PATH (set in the image), not libDir
  oracledb.initOracleClient(process.platform === 'linux' ? {} : { libDir });
}

/** Tests put a fake Oracle in place with this. */
export function setOracleSource(s: OracleSource | null) { override = s; }

export function oracleConfigured(): boolean {
  return !!override || !!oracleSettings().password;
}

/** v46g point 7: what the screens use. Reads of the XXDK_AP_PORTAL_* views the portal keeps a copy of come from that copy
 *  (lib/mirror.ts) once it is loaded and current; everything else - and package calls - go to Oracle. */
export async function oracle(): Promise<OracleSource> {
  if (override) return override;
  const { mirrored } = await import('./mirror.js');
  return mirrored(await oracleLive());
}

/** Oracle itself: the copy job, the live duplicate re-check before supplier creation, package calls. */
export async function oracleLive(): Promise<OracleSource> {
  if (override) return override;
  const s = oracleSettings();
  if (!s.password) throw new Error('Oracle is not configured on this server (ORACLE_PASSWORD not set)');
  initClient();
  pool ??= await oracledb.createPool({ ...s, poolMin: 0, poolMax: 4, poolTimeout: 120, stmtCacheSize: 30, queueTimeout: ORACLE_LIMITS.jobMs });
  return {
    async select(sql, binds = {}) {
      const c = await connect(pool!, 'select');
      try {
        const r = await c.execute(sql, binds as oracledb.BindParameters,
          { outFormat: oracledb.OUT_FORMAT_OBJECT, fetchArraySize: 1000, maxRows: 0 });
        return (r.rows as Row[] ?? []).map(lowerKeys);
      } finally {
        await c.close();
      }
    },
    async columns(sql) {
      const c = await connect(pool!, 'select');
      try {
        const r = await c.execute(`SELECT * FROM (${sql}) WHERE 1 = 0`, {}, { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 1 });
        return (r.metaData ?? []).map(m => ({ name: m.name.toLowerCase(),
          type: m.dbType === oracledb.DB_TYPE_NUMBER || m.dbType === oracledb.DB_TYPE_BINARY_DOUBLE || m.dbType === oracledb.DB_TYPE_BINARY_FLOAT ? 'number' as const
            : m.dbType === oracledb.DB_TYPE_DATE || m.dbType === oracledb.DB_TYPE_TIMESTAMP || m.dbType === oracledb.DB_TYPE_TIMESTAMP_TZ || m.dbType === oracledb.DB_TYPE_TIMESTAMP_LTZ ? 'date' as const
            : m.dbType === oracledb.DB_TYPE_BLOB || m.dbType === oracledb.DB_TYPE_CLOB || m.dbType === oracledb.DB_TYPE_NCLOB || m.dbType === oracledb.DB_TYPE_RAW || m.dbType === oracledb.DB_TYPE_LONG_RAW ? 'blob' as const : 'text' as const }));
      } finally {
        await c.close();
      }
    },
    async call(plsql, binds, outs) {
      if (!packageCallAllowed(plsql)) throw new Error('Only XXDK_AP_PORTAL_PKG may be called');
      const c = await connect(pool!, 'call');
      try {
        const b: Record<string, any> = { ...binds };
        for (const o of outs) b[o] = { dir: oracledb.BIND_OUT, type: o.endsWith('_clob') ? oracledb.CLOB : oracledb.STRING, maxSize: 32767 };
        const r = await c.execute(plsql, b, { autoCommit: true });
        const ob = (r.outBinds ?? {}) as Record<string, any>;
        for (const k of Object.keys(ob)) if (ob[k] && typeof ob[k] === 'object' && 'getData' in ob[k]) ob[k] = await ob[k].getData();
        return ob;
      } finally {
        await c.close();
      }
    },
  };
}

/** The portal may only run one XXDK_AP_PORTAL_PKG procedure or function per call, with bind variables only:
 *  "BEGIN pkg.proc(p_x => :x, …); END;" or "BEGIN :res := pkg.func(…); END;" (the function form was refused
 *  before v28, which stopped load_result at WAIT_SUPPLIER on EBS_TEST, 21-Nov). */
export function packageCallAllowed(plsql: string): boolean {
  return /^\s*BEGIN\s+(:\w+\s*:=\s*)?(apps\.)?xxdk_ap_portal_pkg\.\w+\s*\((\s*p_\w+\s*=>\s*:\w+\s*,?)*\s*\)\s*;\s*END;\s*$/i.test(plsql);
}

export async function closeOracle() {
  if (pool) { await pool.close(5); pool = null; }
}

function lowerKeys(r: Row): Row {
  const o: Row = {};
  for (const k of Object.keys(r)) o[k.toLowerCase()] = r[k];
  return o;
}
