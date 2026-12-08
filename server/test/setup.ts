process.env.DATABASE_URL ??= 'postgres://postgres@/dkap_test?host=/tmp&port=5433';
process.env.APP_ENV = 'test';
process.env.MAIL_LOG_ONLY = 'true';
process.env.AUTH_RATE_MAX = '10000';
