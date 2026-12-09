// Start-up users that cannot be approved by anyone yet, because nobody exists to approve them.
//  - Empty portal: creates two Admins and two AP Finance users.
//      npm run bootstrap -- admin1@dorfketal.com "Name" admin2@dorfketal.com "Name" fin1@dorfketal.com "Name" fin2@dorfketal.com "Name"
//  - UAT with ADMIN_WITH_FINANCE=true: may instead give two people who each get Admin AND AP Finance.
//      npm run bootstrap -- miteshkatelia@dorfketal.com "Mitesh Katelia" amar.varma@dorfketal.com "Amar Varma"
//  - Portal with fewer than two active Admins (needed since 19-Nov: a second Admin approves roles): adds the missing Admin(s).
//      npm run bootstrap -- admin2@dorfketal.com "Name"
// Every other user and role goes through the portal with second-user approval.
import { pool, tx } from './db.js';
import { config } from './config.js';
import { audit } from './lib/audit.js';
import { issueSetPasswordLink } from './routes/auth.js';
import { addToMailAllow } from './lib/mail.js';

const a = process.argv.slice(2);
if (a.length % 2) { console.error('Give pairs: e-mail "Full name"'); process.exit(1); }
const pairs: [string, string][] = [];
for (let i = 0; i < a.length; i += 2) pairs.push([a[i].toLowerCase(), a[i + 1]]);
for (const [e] of pairs) if (!e.endsWith('@dorfketal.com')) { console.error(`${e} is not a @dorfketal.com address`); process.exit(1); }

const users = (await pool.query('SELECT count(*)::int n FROM app_user')).rows[0].n;
const admins = (await pool.query(
  `SELECT count(DISTINCT u.id)::int n FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.role_code='ADMIN' AND g.status='ACTIVE'
    WHERE u.status IN ('ACTIVE','INVITED')`)).rows[0].n;

let plan: [string, string, string[]][];
if (users === 0) {
  if (pairs.length === 2 && config.adminWithFinance) {
    plan = pairs.map(([e, n]) => [e, n, ['ADMIN', 'AP_FINANCE']]);
  } else if (pairs.length === 4) {
    plan = pairs.map(([e, n], i) => [e, n, [i < 2 ? 'ADMIN' : 'AP_FINANCE']]);
  } else {
    console.error(config.adminWithFinance
      ? 'Empty portal: give 2 people (each gets Admin + AP Finance) or 2 Admins and 2 AP Finance users (4 pairs)'
      : 'Empty portal: give 2 Admins and 2 AP Finance users (4 pairs)');
    process.exit(1);
  }
  if (new Set(plan.map(x => x[0])).size !== plan.length) { console.error('The same e-mail is given twice'); process.exit(1); }
} else if (admins < 2) {
  plan = [];
  for (const [e, n] of pairs) {
    if ((await pool.query('SELECT 1 FROM app_user WHERE login_id=$1', [e])).rowCount) continue;   // already there
    if (admins + plan.length >= 2) break;
    plan.push([e, n, ['ADMIN']]);
  }
  if (!plan.length) { console.log('Nothing to add.'); process.exit(0); }
} else {
  console.log('Users already exist and there are two Admins; nothing to do. Use the portal.');
  process.exit(0);
}

await tx(async c => {
  // v47j (3.82): outside PROD these users go on the UAT mail list first, so the set-password e-mail and login codes reach them
  const added = await addToMailAllow(c, plan.map(p => p[0]), 'Bootstrap at install');
  if (added.length) console.log(`Added to the UAT mail list (mail_allow_to): ${added.join(', ')}`);
  for (const [email, name, roles] of plan) {
    const id = Number((await c.query(`INSERT INTO app_user(login_id, full_name, user_type, ou_access, request_ref)
       VALUES ($1,$2,'STAFF',ARRAY[722,102,1193,1499,1801],'Bootstrap at install') RETURNING id`, [email, name])).rows[0].id);
    for (const role of roles)
      await c.query(`INSERT INTO role_grant(app_user_id, role_code, status, reason, requested_by, decided_by, decided_at)
                     VALUES ($1,$2,'ACTIVE','Bootstrap at install',$1,$1,now())`, [id, role]);
    await audit(c, { actorId: null, action: 'BOOTSTRAP_USER', entity: 'app_user', entityKey: email, newValue: { roles } });
    await issueSetPasswordLink(c, id, email, 'INVITE');
    console.log(`Created ${roles.join(' + ')} ${email}; set-password link e-mailed.`);
  }
});
await pool.end();
