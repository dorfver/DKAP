// v48c (Decision Log 4.16): READ-ONLY check of portal e-mail through Microsoft Graph, run on the server:
//   docker compose exec app node dist/src/mailCheck.js                       -> sign-in, permissions, sender mailbox (sends nothing)
//   docker compose exec app node dist/src/mailCheck.js you@dorfketal.com     -> the same, then ONE test mail to that address
// Uses GRAPH_TENANT_ID / GRAPH_CLIENT_ID / GRAPH_CLIENT_SECRET and MAIL_FROM (empty = INTAKE_MAILBOX) from the server's .env.
// Prints no secret. The test mail does not go through the portal database (mail_outbox) and is not held by mail_allow_to.
import { config } from './config.js';
import { sendToken, tokenRoles, graphSend, mailSendConfigured } from './lib/graphMail.js';

const to = process.argv[2];
const ok = (s: string) => console.log(`OK    ${s}`);
const bad = (s: string) => { console.log(`ERROR ${s}`); process.exitCode = 1; };

console.log(`Sender (MAIL_FROM): ${config.mail.from || '(empty)'}   invoice mailbox (INTAKE_MAILBOX): ${config.graph.mailbox || '(empty)'}   MAIL_LOG_ONLY: ${config.logMailInsteadOfSend}`);
if (!mailSendConfigured()) {
  bad('GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET and MAIL_FROM (or INTAKE_MAILBOX) must all be set in .env');
  process.exit(1);
}
if (config.logMailInsteadOfSend) console.log('NOTE  MAIL_LOG_ONLY=true: the portal itself does not send real mail (only this check does). Set MAIL_LOG_ONLY=false on UAT / PROD.');
try {
  const tok = await sendToken(true);
  ok('Microsoft sign-in');
  const roles = tokenRoles(tok);
  console.log(`      permissions of the app: ${roles.join(', ') || '(none)'}`);
  if (roles.includes('Mail.Send')) ok('Mail.Send present'); else bad('Mail.Send missing - IT adds it (Application permission) and grants admin consent');
  const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.mail.from)}/mailFolders/sentitems?$select=displayName,totalItemCount`,
    { headers: { authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(30_000) });
  const j: any = await r.json().catch(() => ({}));
  if (r.ok) ok(`sender mailbox reachable - Sent Items holds ${j.totalItemCount} mail(s)`);
  else bad(`sender mailbox not reachable (${r.status} ${j?.error?.code ?? ''}): ${String(j?.error?.message ?? '').slice(0, 160)}`);
  if (to) {
    await graphSend(to, 'AP Portal - mail check (Microsoft Graph)', `Test mail from the AP Portal server (${config.baseUrl}, ${config.env}) sent through Microsoft Graph as ${config.mail.from}.\nNo action needed.`);
    ok(`test mail sent to ${to} - check that Inbox, and the copy in Sent Items of ${config.mail.from}`);
  } else console.log('      (nothing sent - add an e-mail address to send one test mail)');
} catch (e) { bad((e as Error).message); }
