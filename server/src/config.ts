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
  smtp: {
    host: process.env.SMTP_HOST ?? '',
    port: Number(process.env.SMTP_PORT ?? '25'),
    user: process.env.SMTP_USER ?? '',
    pass: process.env.SMTP_PASS ?? '',
    from: process.env.SMTP_FROM ?? 'ap.portal@dorfketal.com',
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
