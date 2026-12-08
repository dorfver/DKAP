# Dorf Ketal AP Portal – Release 1 – Install guide (UAT)

Delivery: release package (zip) in OneDrive › AP Automation › Claude outputs, copied to the server by IT (option 2, decided 19-Nov). Each version has its own number (v8, v9 …).

Release 1 contains sign-in (user ID + password + e-mailed code), users and roles with second-user approval, the masters (employee, business line map, ineligible HSN/SAC, OU and location, advance requesters, settings) and the audit trail. It does not connect to Oracle yet; that starts in Release 2 (EBS_TEST, 172.25.25.112:1531/EBS_TEST, user XXDK_PORTAL).

## 1. What IT provides
| Item | Value |
|---|---|
| Linux server (UAT) | Docker Engine 24+ with the compose plugin; outbound access to Docker Hub, or the two images loaded from file (section 6) |
| Web address | `https://<uat address>` with a TLS certificate on a reverse proxy (nginx / Apache / load balancer) forwarding to `127.0.0.1:8080` |
| SMTP relay | host and port; user and password only if the relay needs them; sender `ap.portal@dorfketal.com` allowed |
| Backups | daily copy of the `dkap_pg` volume or a `pg_dump` (section 5) |

The portal database is PostgreSQL 16, which runs in its own container on the same server (IT, 18-Nov). If IT prefers a separate database server, set `DATABASE_URL` to it and remove the `db` service.

## 2. First install
```bash
unzip DK_AP_Portal_R1.zip -d /opt/dkap && cd /opt/dkap/deploy
cp .env.example .env && chmod 600 .env      # fill BASE_URL, DB_PASSWORD, SMTP_*; UAT keeps ADMIN_WITH_FINANCE=true
docker compose build                         # builds image dkap-portal:r1
docker compose up -d                         # starts db + app; app applies database changes at start
docker compose logs -f app                   # wait for "Server listening"
curl -s http://127.0.0.1:8080/api/health     # {"ok":true,"env":"uat"}
```
Use only letters and digits in `DB_PASSWORD`, or URL-encode it, because it goes inside `DATABASE_URL`.

## 3. Load the starting data and the first users (once)
UAT (decided 19-Nov): two people, each Admin + AP Finance (needs `ADMIN_WITH_FINANCE=true` in `.env`):
```bash
docker compose exec app node dist/src/seed.js
docker compose exec app node dist/src/bootstrap.js \
  miteshkatelia@dorfketal.com "Mitesh Katelia" amar.varma@dorfketal.com "Amar Varma"
```
PROD (Admin and AP Finance kept separate, `ADMIN_WITH_FINANCE=false`): two Admins and two AP Finance users:
```bash
docker compose exec app node dist/src/bootstrap.js \
  <admin1>@dorfketal.com "<Admin 1 name>" <admin2>@dorfketal.com "<Admin 2 name>" \
  <finance1>@dorfketal.com "<Finance 1 name>" <finance2>@dorfketal.com "<Finance 2 name>"
```
- Seed loads 1,584 employees (4 marked ended: 1 Exited, 3 FnF), 50 ineligible HSN/SAC codes, 25 business line rows, 8 OU/location rows and the lists of values (GL segments, OUs / locations / GSTINs, government HSN / SAC list). Running it again changes nothing except refreshing the lists.
- Bootstrap works only on an empty user table. It creates the first users (UAT: Mitesh and Amar, each Admin + AP Finance; PROD: two Admins and two AP Finance users) without approval, because nobody exists yet to approve (a second Admin approves roles, a second AP Finance user approves master changes – D36, 19-Nov). Each gets a set-password link by e-mail (valid 24 hours). Every later user and role goes through the portal with second-user approval.
- The OU and location master carries the GL location segments of the FSD location map (s.8): Taloja Plant 103, Malad HO and HO ISD 101 (AP may pick 102 / 113 / 115), Jamnagar 110, Dadra 104, Dahej 111, Mundra 105, Lote 151.

## 3a. Check the Oracle connection (READ-ONLY, from the UAT server)
```bash
docker compose exec -e ORACLE_PASSWORD='<from secure channel>' app node dist/src/oracleCheck.js
```
Connects as XXDK_PORTAL to 172.25.25.112:1531/EBS_TEST (override with ORACLE_CONNECT / ORACLE_USER), prints the database, service and Oracle time, and lists the XXDK_AP_PORTAL_*_V views it can see. It changes nothing. Error NJS-503 means the network route from the server to port 1531 is not open yet.

## 3b. Switch on the Oracle read-back (Release 2, from package v11)
The portal reads Oracle EBS through the read-only views XXDK_AP_PORTAL_*_V (Oracle team, script
Queries\DK_AP_Portal_Oracle_Views_v1.24.sql) as the database user XXDK_PORTAL. It never writes to Oracle.
0. The image includes Oracle Instant Client 21 (downloaded from download.oracle.com while building; without internet put the zip in deploy/instantclient/, see the README there). It is needed because the XXDK_PORTAL password on EBS uses the older 10G password type (error NJS-116 without it).
1. IT opens the route from the portal server to the Oracle database (UAT: 172.25.25.112 port 1531) and checks it with step 3a.
2. Put the XXDK_PORTAL password in `deploy/.env` as `ORACLE_PASSWORD=` (from the secure channel; never e-mail it), then `docker compose up -d`.
3. The log shows "Oracle read-back is on". In the portal, Administration › Oracle connection: an Admin clicks Run now for both jobs; both should end OK.
4. From then on the portal reads invoice, hold and payment status every 30 minutes, the UTR once a day at 12:00 (after the morning bank reconciliation), and refreshes the lists of values (GL segments, terms, pay groups, payment methods, currencies, hold codes, MSME lists) every night at 02:00. Both are settings (Masters › Settings: oracle_status_minutes, oracle_utr_hour, oracle_lov_hour, oracle_first_load_days).
A failed run is shown on that page with the Oracle error and is retried at the next interval; the screens keep using the last copy.

## 3c. Supplier onboarding (from package v17)
- Add `DATA_KEY=` to `deploy/.env` (generate once with `openssl rand -base64 32`; keep it in the password safe, never change it). It encrypts supplier bank account numbers in the portal database. Without it, saving a supplier bank account fails with "DATA_KEY is not set".
- The proxy must accept uploads up to 10 MB (`client_max_body_size 10m`; supplier documents are up to 3 MB each, setting supplier_doc_max_mb).
- Duplicate checks read V11 / V12 / V13 (read-only).
- Creating approved suppliers in Oracle (from v22): there is no on/off setting. It needs the Oracle connection (step 3b) and the package `XXDK_AP_PORTAL_PKG` from Queries\DK_AP_Portal_Supplier_Pkg_v1.6.sql (spec and body VALID, EXECUTE granted to XXDK_PORTAL).
  1. AP Finance approves the request (the inviter plus one other AP Finance user).
  2. A Master Data user who did not invite or approve it opens Master Data › Ready for Oracle, runs the duplicate check, then clicks Create in Oracle (or Link existing & add site).
  3. The portal checks the request every 30 seconds (Masters › Settings › oracle_supplier_poll_seconds, 10–300): supplier, sites per OU, contacts, bank, India registrations. It ends as Active with the Oracle supplier number; a failed step shows Oracle error with the message and a Retry button (Master Data).
  4. Check the result with PART 3 (C1–C3) of the package script and in Master Data › Created / linked.
- City list (from v27): the Oracle team creates view V25 `XXDK_AP_PORTAL_CITY_V` from Queries\DK_AP_Portal_Oracle_Views_v1.25.sql (only the V25 block and its GRANT are new). The nightly list refresh then loads India cities by state; to load them at once, an Admin clicks Run now on Lists of values (Administration › Oracle connection). Until then the City field is typed.

## 3d. Non-PO invoices (Release 3, from package v32)
- Oracle: XXDK_AP_PORTAL_PKG v2.5 or later (Queries\DK_AP_Portal_Supplier_Pkg_v2.5.sql) – invoice load, import, validation and the supplier site payment method. DK_AP_PORTAL's Payables responsibility in each OU must have Payables Open Interface Import and Invoice Validation in its request group.
- Lists: Oracle connection › Run now on "Lists of values" loads the purchase GST rates per OU (view V16) into the gst_rate list; until then the Taloja rates from the pre-checks are used.
- Settings: invoice_payment_method (DK_ELEC_METHOD), invoice_round_off_account (per OU), invoice_max_age_days (180), oracle_invoice_poll_seconds (30).

## 4. Reverse proxy (example, nginx)
```nginx
server {
  listen 443 ssl; server_name <uat address>;
  ssl_certificate /etc/ssl/dkap.crt; ssl_certificate_key /etc/ssl/dkap.key;
  client_max_body_size 10m;
  location / { proxy_pass http://127.0.0.1:8080; proxy_set_header Host $host;
               proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto https; }
}
```
Keep `COOKIE_SECURE=true` so the session cookie is sent only over HTTPS.

## 5. Backup and restore
```bash
docker compose exec -T db pg_dump -U dkap -Fc dkap > /backup/dkap_$(date +%F).dump
docker compose exec -T db pg_restore -U dkap -d dkap --clean < /backup/dkap_<date>.dump
```

## 6. Upgrade to a new release
```bash
cd /opt/dkap && unzip -o DK_AP_Portal_R<n>.zip && cd deploy
RELEASE=r<n> docker compose build && RELEASE=r<n> docker compose up -d
```
Database changes are applied once at start (table `schema_migration`). To roll back, start the previous image tag and restore the backup taken before the upgrade.

Without internet on the server (no access to Docker Hub and the npm registry), build on a machine that has it – Mitesh's PC already has Docker Desktop – then copy the images across:
`docker save dkap-portal:r1 postgres:16-alpine | gzip > dkap_r1_images.tar.gz`, then on the server run `docker load < dkap_r1_images.tar.gz`.

## 7. Security settings in this release (TSD s.4, D36)
- Password: at least 12 characters, three character kinds, not the user ID, not one of the last 5; changed every 90 days.
- Login code: 6 digits, e-mailed, valid 10 minutes, 5 tries.
- Lock for 15 minutes after 5 wrong passwords; sign-out after 30 minutes idle; accounts not used for 90 days are disabled (checked every hour).
- Approvals: role grants need a second Admin; every master or setting change needs a second AP Finance user (D36, 19-Nov). Admin cannot also hold AP Finance, Approver or Master Data; in UAT only, `ADMIN_WITH_FINANCE=true` allows Admin + AP Finance (19-Nov). The setting is ignored when `APP_ENV=prod`. Users, roles and the audit trail are visible to Admin only.
- Every sign-in, change and approval is written to the audit trail with before and after values.
- The values are settings in the portal (Masters › Settings), changed with second-user approval.
- Login codes and links are never stored in the mail log when real e-mail is on (`MAIL_LOG_ONLY=false`).

## 8. For developers
```bash
cd server && npm ci && npm test          # 34 automated tests against a local PostgreSQL (DATABASE_URL)
npm run dev                              # API on :8080
cd ../web && npm ci && npm run dev       # pages on :5173, API proxied to :8080
```
