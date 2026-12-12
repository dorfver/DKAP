// Configuration comes only from environment variables (set per environment on the server),
// never from code. See deploy/.env.example.
function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing environment variable ${name}`);
  return v;
}

export const config = {
  env: env('APP_ENV', 'dev'),                       // dev | uat | prod
  port: Number(env('PORT', '8080')),
  baseUrl: env('BASE_URL', 'http://localhost:8080'), // used in e-mailed links
  databaseUrl: env('DATABASE_URL', 'postgres://postgres@localhost:5432/dkap'),
  cookieSecure: env('COOKIE_SECURE', 'false') === 'true',
  // v48c (Decision Log 4.16, Mitesh 12-Dec-2026 12:18 "finalized"): every portal e-mail is sent through Microsoft Graph
  // (sendMail) as MAIL_FROM with the same app registration as the invoice mailbox (GRAPH_*). SMTP is gone: IT ends the
  // relay in Jan-2027. Empty MAIL_FROM = the invoice mailbox (UAT: aptestho@dorfketal.com). A copy stays in its Sent Items.
  mail: {
    from: (process.env.MAIL_FROM || process.env.INTAKE_MAILBOX || '').trim(),
  },
  // v46i (3.41 pt 4): invoice mailbox read through Microsoft Graph (app registration with Mail.ReadWrite on that mailbox);
  // v48c (4.16): the same app also sends the portal's e-mail (Mail.Send, limited by IT to that mailbox)
  graph: {
    tenantId: process.env.GRAPH_TENANT_ID ?? '',
    clientId: process.env.GRAPH_CLIENT_ID ?? '',
    clientSecret: process.env.GRAPH_CLIENT_SECRET ?? '',
    mailbox: (process.env.INTAKE_MAILBOX ?? '').trim(),
  },
  // requests per minute per IP on login, code, set-password and forgot-password
  authRateMax: Number(env('AUTH_RATE_MAX', '10')),
  webDir: env('WEB_DIR', '../web/dist'),
  // DEV only: show login codes and links in the server log instead of e-mailing them
  logMailInsteadOfSend: env('MAIL_LOG_ONLY', 'true') === 'true',
  // UAT only (decided 19-Nov): one person may hold Admin and AP Finance together, so two people can run UAT.
  // Ignored in PROD, where Admin and AP Finance stay separate (D36).
  adminWithFinance: env('ADMIN_WITH_FINANCE', 'false') === 'true' && env('APP_ENV', 'dev') !== 'prod',
};
