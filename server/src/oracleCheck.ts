// READ-ONLY connection check to Oracle EBS (no data changed). Run on the portal server:
//   ORACLE_CONNECT=172.25.25.112:1531/EBS_TEST ORACLE_USER=XXDK_PORTAL ORACLE_PASSWORD=*** npm run oracle-check:prod
// The password comes from the secure channel and is never written to a file in the repository.
import oracledb from 'oracledb';
import { initClient } from './lib/oracle.js';

const connectString = process.env.ORACLE_CONNECT ?? '172.25.25.112:1531/EBS_TEST';
const user = process.env.ORACLE_USER ?? 'XXDK_PORTAL';
const password = process.env.ORACLE_PASSWORD;
if (!password) { console.error('Set ORACLE_PASSWORD'); process.exit(1); }

initClient();
const c = await oracledb.getConnection({ user, password, connectString });
try {
  const db = await c.execute<[string, string, string]>(
    `SELECT sys_context('USERENV','DB_NAME'), sys_context('USERENV','SERVICE_NAME'), TO_CHAR(SYSDATE,'DD-MON-YYYY HH24:MI') FROM dual`);
  console.log('Connected:', { user, database: db.rows![0][0], service: db.rows![0][1], oracleTime: db.rows![0][2], driver: oracledb.versionString, thin: oracledb.thin });
  const v = await c.execute<[string]>(`SELECT view_name FROM all_views WHERE view_name LIKE 'XXDK_AP_PORTAL%' ORDER BY 1`);
  console.log(`Portal views visible to ${user}: ${v.rows!.length}`, v.rows!.map(r => r[0]).join(', ') || '(none yet)');
  // Session language and the list views (v14 diagnostic: the nightly list job read only AP hold codes, 19-Nov)
  const nls = await c.execute<[string, string, string, string]>(
    `SELECT USERENV('LANG'), (SELECT value FROM nls_session_parameters WHERE parameter='NLS_LANGUAGE'),
            (SELECT value FROM nls_session_parameters WHERE parameter='NLS_TERRITORY'), SYS_CONTEXT('USERENV','CURRENT_EDITION_NAME') FROM dual`);
  console.log('Session:', { lang: nls.rows![0][0], nlsLanguage: nls.rows![0][1], territory: nls.rows![0][2], edition: nls.rows![0][3] });
  const gl = await c.execute<[string, number]>(`SELECT value_set, COUNT(*) FROM apps.xxdk_ap_portal_gl_v GROUP BY value_set ORDER BY 1`);
  console.log('GL view (all rows):', gl.rows!.map(r => `${r[0]} ${r[1]}`).join(', ') || '(no rows)');
  const lk = await c.execute<[string, number]>(`SELECT list_name, COUNT(*) FROM apps.xxdk_ap_portal_lookup_v GROUP BY list_name ORDER BY 1`);
  console.log('Lookup view (all rows):', lk.rows!.map(r => `${r[0]} ${r[1]}`).join(', ') || '(no rows)');
} finally {
  await c.close();
}
