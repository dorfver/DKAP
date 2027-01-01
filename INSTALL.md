# Dorf Ketal AP Portal – Release 1 – Install guide (UAT)

Delivery: release package (zip) in OneDrive › AP Automation › Claude outputs, copied to the server by IT (option 2, decided 19-Nov). Each version has its own number (v8, v9 …).

Release 1 contains sign-in (user ID + password + e-mailed code), users and roles with second-user approval, the masters (employee, business line map, ineligible HSN/SAC, OU and location, advance requesters, settings) and the audit trail. It does not connect to Oracle yet; that starts in Release 2 (EBS_TEST, 172.25.25.112:1531/EBS_TEST, user XXDK_PORTAL).

## 1. What IT provides
| Item | Value |
|---|---|
| Linux server (UAT) | Docker Engine 24+ with the compose plugin; outbound access to Docker Hub, or the two images loaded from file (section 6) |
| Web address | `https://<uat address>` with a TLS certificate on a reverse proxy (nginx / Apache / load balancer) forwarding to `127.0.0.1:8080` |
| E-mail (v48c) | Microsoft Graph app registration (tenant ID, client ID, client secret + expiry) with **Mail.ReadWrite** and **Mail.Send** (application, admin consent), limited to the portal mailbox by an Exchange application access policy; the portal mailbox (UAT `aptestho@dorfketal.com`). No SMTP relay. Outbound HTTPS 443 to login.microsoftonline.com, graph.microsoft.com, outlook.office.com |
| Backups | daily copy of the `dkap_pg` volume or a `pg_dump` (section 5) |

The portal database is PostgreSQL 16, which runs in its own container on the same server (IT, 18-Nov). If IT prefers a separate database server, set `DATABASE_URL` to it and remove the `db` service.

## 2. First install
```bash
unzip DK_AP_Portal_R1.zip -d /opt/dkap && cd /opt/dkap/deploy
cp .env.example .env && chmod 600 .env      # fill BASE_URL, DB_PASSWORD, GRAPH_*, MAIL_FROM; UAT keeps ADMIN_WITH_FINANCE=true (APP_DB_PASSWORD, PG_LOG_DIR: empty until go-live)
docker compose build                         # builds dkap-portal:r1 and dkap-db:16-pgaudit
docker compose up -d                         # db, then migrate (database changes), then app
docker compose logs -f app                   # wait for "Server listening"
curl -s http://127.0.0.1:8080/api/health     # {"ok":true,"env":"uat"}
```
Use only letters and digits in `DB_PASSWORD` and `APP_DB_PASSWORD`, or URL-encode them, because they go inside `DATABASE_URL`.

### 2a. Database logins and the database log (v45, ITGC B1) – switched on at go-live
**Until go-live (Mitesh 30-Nov-2026, Decision Log 3.30):** one database password (`DB_PASSWORD`) for the migrations and the portal;
no `dkap_app` login, no server log folder (the database log stays in the Docker volume `dkap_pglog`). The portal's own audit trail
is unchanged: hash-chained (Audit page › Verify audit trail), audit rows cannot be changed or deleted, no hard deletes, field change log.
**At go-live** (PROD Cutover checklist): IT sets `APP_DB_PASSWORD` and `PG_LOG_DIR` in `.env`, creates the log folder
(`sudo mkdir -p /var/log/dkap-pg && sudo chown 70:70 /var/log/dkap-pg && sudo chmod 750 /var/log/dkap-pg`), changes the app's
`DATABASE_URL` in `docker-compose.yml` to `postgres://dkap_app:${APP_DB_PASSWORD}@db:5432/dkap` and runs `docker compose up -d`.
From then on the table below applies.

| Login | Who holds the password | Used by | Can do |
|---|---|---|---|
| `dkap` (owner, `DB_PASSWORD`) | IT only, in the password safe | the `migrate` step at each start; backups | everything (design changes) |
| `dkap_app` (`APP_DB_PASSWORD`) | IT; given only to the `app` container | the portal | read and write data; cannot change the table design, cannot change or delete audit rows, cannot truncate |
| `dkap_readonly` (`READONLY_DB_PASSWORD`, optional) | IT; issued on request | reports, auditor extracts | read only; no sign-in tokens or password history |

- The `migrate` step sets the `dkap_app` / `dkap_readonly` passwords from `.env` every start, so a password is changed by editing `.env` and running `docker compose up -d`.
- The `app` container never receives `DB_PASSWORD`. Nobody from the AP team holds the owner password.
- pgaudit writes design changes, role changes and any data change made directly in the database (not through the portal) to the database log in `PG_LOG_DIR` (default `/var/log/dkap-pg`, one file per day). The portal's own changes are not repeated there; they are in the portal audit trail, which is hash-chained (Audit page › Verify audit trail).
- IT keeps the log files for at least 8 years (same as the books) and copies them to the company backup with the database dumps.
- Upgrading an existing UAT from v44b or earlier: add `APP_DB_PASSWORD` and `PG_LOG_DIR` to `.env`, create the log folder as above, then `docker compose build && docker compose up -d`. The data volume is used as it is (same PostgreSQL 16 Alpine base).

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
- The proxy must accept uploads up to 45 MB (`client_max_body_size 45m`; supplier documents are up to 3 MB each, setting supplier_doc_max_mb; agreements up to 30 MB from v46g).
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

## 3e. PO bills and PO copies (v46, Decision Log 3.24 / 3.25)
- Oracle: views **v1.31** (Queries\DK_AP_Portal_Oracle_Views_v1.31.sql, PART v1.31: V09 / V10 re-created with more columns, V36–V39 new) and package **v3.1** (Queries\DK_AP_Portal_Supplier_Pkg_v3.1.sql = v3.0 + `submit_po_print` / `po_print_url`). v3.1 replaces v3.0; create v3.1 directly if v3.0 was never created.
- Oracle: add the PO print programs to the request group of **each DK_AP_PORTAL Payables responsibility**: DK Dadra PO Print (DKCIPOPRINT), DK Taloja PO Print (DKCPOTLJ), DK Dahej PO Print (DKCPODHJ), DK Mundra PO Print (DKCPOMUNDRA), DK Dahej PO Print- Engg (DKCPODHJ_ENGG), DK Taloja PO Print- Engg (DKCPOIND_ENGG). Without this the print request is refused and the copy goes to My work after 3 tries.
- Network: the portal server must reach the **EBS web tier** (EBS_TEST: dkoracledev port 8010) over HTTP(S) to download the printed PDF from the view-output link. If the server reaches it by another name, set `ORACLE_WEB_URL` in `deploy/.env` (e.g. `http://dkoracledev:8010`).
- Settings (Masters › Settings, maker-checker): `po_contacts` (Stores e-mail per OU, Tax e-mail, buyer fallback), `portal_go_live` (YYYY-MM-DD; ERS invoices before it are never claimed), `po_match` (scores, tolerances, alert days), `po_copy` (on/off, every 15 minutes, 3 tries, e-mail with the PDF).
- Jobs: PO bills read-back every 5 minutes; PO copies every `po_copy.intervalMinutes`. Both run only when Oracle is configured, one server at a time.
- v46f: migration 045; the version comes from `release.json` and the build time is set by the Docker build. **At go-live:** Masters › Settings › `portal_display` = `{"showBuildTime":false,"envLabel":""}` (UAT: envLabel `UAT`).
- v46g: migration 046 and **views v1.35** (run `DK_AP_Portal_Oracle_Views_v1.35.sql` before or with this release; until then the screens keep reading Oracle live). The portal copy of Oracle data (schema `mx`; about 50,000 POs and 27,000 supplier sites on PROD) loads at 01:00 IST the first night (or Admin › Oracle connection › Full load now); settings `oracle_copy`, `agreement_doc_max_mb`, `draft_keep`. If a reverse proxy is put in front of the portal later, its upload limit must allow 45 MB (agreements).
- v46i (Decision Log 3.40–3.42): migration 049 runs by itself. Oracle: package **v3.5** (`Queries\DK_AP_Portal_Supplier_Pkg_v3.5.sql`, spec + body as APPS; I0, PK3, PK5 – new `reload_sites`, reject reasons from AP_SUPPLIER_INT_REJECTIONS); without it everything works except Retry of a rejected supplier site. **E-mail (UAT):** `SMTP_HOST=172.25.25.188`, `SMTP_PORT=25`, no user / password, `SMTP_FROM=aptest.portal@dorfketal.com`, `SMTP_TLS=try` (off / try / verify), `MAIL_LOG_ONLY=false`; outside PROD real mail goes only to the addresses in Masters › Settings › `mail_allow_to` (empty = nothing is sent; others are kept as BLOCKED in the mail log). **Invoice mailbox (D30):** `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID`, `GRAPH_CLIENT_SECRET` (secure channel only), `INTAKE_MAILBOX=aptestho@dorfketal.com`; outbound HTTPS to login.microsoftonline.com and graph.microsoft.com; then Masters › Settings › `mail_intake` enabled true (secretExpires = the secret's expiry, Admin is warned 30 days before); Administration › Oracle connection › Invoice mailbox › Read now. The nightly Lists of values run now also loads the PIN code and town of each Dorf Ketal location (V49) for the bill-to matching.
- v47a (Decision Log 3.60, Mitesh 07-Dec): advance application through the portal removed (phase 2). **Oracle: package stays v3.5 – do not create v3.6**; views **v1.37** still needed. No migration, no .env change. Install v47a directly (it contains v47).
- v47b (Decision Log 3.64, Mitesh 07-Dec 14:29): weekly consolidated mail of old advances to the AP Managers instead of mails one by one; open advances (V56) read once an hour. Migration **052_v47b.sql** (runs by itself: settings advance_control.oldDigestWeekday = 1 Monday, oracle_open_prepay_minutes = 60). Oracle: package v3.6 (on EBS_TEST, also for PROD, 3.63) and views v1.37 (on EBS_TEST since 07-Dec). No .env change. Install v47b directly (it contains v47 and v47a).
- v47c (Decision Log 3.65, Mitesh 07-Dec 15:20): Retry of a rejected supplier site also corrects the units still waiting with the old address and reuses the address the supplier already has in Oracle. **Oracle: package v3.7** (`Queries\DK_AP_Portal_Supplier_Pkg_v3.7.sql`: PK10, PART 1, I0, PK11 → PKG37_VALIDATION.xlsx) – replaces v3.6 on EBS_TEST and is the version for PROD. No migration, no .env change. Install v47c directly (it contains v47 – v47b).
- v47d (Decision Log 3.66, Mitesh 07-Dec 16:11): foreign bank by SWIFT in BRANCH_NUMBER with the bank's home country; contact through Oracle's contact API when the import rejects it without a reason. **Oracle: package v3.8** (`Queries\DK_AP_Portal_Supplier_Pkg_v3.8.sql`: PK12, PART 1, I0, PK13 → PKG38_VALIDATION.xlsx) – replaces v3.7 on EBS_TEST and is the version for PROD. No migration, no .env change. Install v47d directly (it contains v47 – v47c).
- v47e (Decision Log 3.68, Mitesh 07-Dec 18:29): GSTR-2B consolidated report, invoice screen speed and two-source verification, "shown on the invoice" tick for required documents, Indexer Save on the queue item. Migration **053_v47e.sql** (runs by itself: GSTR-2B document key and upload coverage, index_item saved columns, setting gstr2b.excludeGstins = the ISD GSTIN). Oracle unchanged (package v3.8, views v1.37). No .env change. Install v47e directly (it contains v47 – v47d).
- v47f (Decision Log 3.69, Mitesh 07-Dec 19:50): GSTR-2B link by hand (Tax team), column bands, Indexer list count = invoice screen, AI values kept with each reading, Read again, GSTR-2B as second source. Migration **054_v47f.sql** (runs by itself: gst_match manual-link columns, doc_reading ai_result / reread_note; queue items still to index that were read before v47e are put back for one more reading – each uses the AI once, so a large queue takes some minutes and a small AI cost). Oracle unchanged (package v3.8, views v1.37). No .env change. Install v47f directly (it contains v47 – v47e).
- v47g (Decision Log 3.70 – 3.73, Mitesh 08-Dec 14:40): e-mail intake from suppliers not on the portal (Oracle look-up, AP Finance tasks), supplier pre-load with two-Admin approval, Udyam → MSME, GSTR-6A, GSTR-2B voucher / GL date / differences, reconciliation sign and go-live, Mark as explained, submit bar, approval set-up check, search panels. Migration **055_v47g.sql** (runs by itself: recon_explained, intake_supplier_task, supplier_preload, setting supplier_preload with the exclusions, return_type on 2B rows). Set **portal_go_live** (Admin › Settings) before the reconciliation is used in UAT. The pre-load needs the nightly Oracle copy of suppliers (mx.sup_v, already in the mirror). Oracle unchanged (package v3.8, views v1.37). No .env change. Install v47g directly (it contains v47 – v47f).
- v47h (Decision Log 3.75 / 3.76, Mitesh 08-Dec 16:23): blank invoice screen of v47g fixed; Back returns to the page the bill was opened from; GSTR-2B Link column frozen; Unsaved changes only for data entry; Sanction screening summary and runs; Users and roles in two tabs. **No migration**, no .env change, Oracle unchanged (package v3.8, views v1.37). Install v47h directly (it contains v47 – v47g). For developers: `web` build now runs a hooks check first (`npm run lint`), and `server/test/ui-smoke.ts` opens every page in headless Chrome before a release.
- v47i (Decision Log 3.78 / 3.79, Mitesh 08-Dec 18:09): Submit time limits and mail after the save, Pending with, Next for approval, Sending to Oracle card, Agreement row, TDS of the site with AP confirmation, Refresh feedback, update note since last seen, version line in the left menu. **No migration**, no .env change, **no package change** (npm ci stays cached), Oracle unchanged (package v3.8, views v1.37). The mail relay now times out after 15 s / 30 s instead of 2 / 10 minutes. Install v47i directly (it contains v47 – v47h).
- v47j (Decision Log 3.82, Mitesh 08-Dec 20:39): outside PROD the bootstrap command adds the bootstrap users to `mail_allow_to` before it e-mails their set-password links (printed: "Added to the UAT mail list …"; audit MAIL_ALLOW_ADDED). In PROD the list is not used and nothing is added. No migration, no .env change, no package change. Install v47j directly (it contains v47 – v47i).
- v48 (Decision Log 3.83 – 3.90, Mitesh 08-Dec 23:47): PO page **Revisions** tab (every approved revision and what changed) and **one** Supplier Sites / Contacts import for all OUs of a supplier. Migration **056_v48.sql** (runs by itself: table po_rev_cache, setting `oracle_all_ou_resp` = DKCIPL_PAYABLES_MANAGER). **Oracle:** views **v1.38** (`Queries\DK_AP_Portal_Oracle_Views_v1.38.sql`: V57 – V59 on the PO archive, READ-ONLY; VA64 – VA67 → V138_VALIDATION.xlsx) and package **v3.9** (`Queries\DK_AP_Portal_Supplier_Pkg_v3.9.sql`: PK14, PART 1, I0, PK15 → PKG39_VALIDATION.xlsx). Without them the Revisions tab shows a message and supplier imports run per OU as before. No .env change, no new outbound address, no package.json change. Install v48 directly (it contains v47 – v47j).
- v48b (Decision Log 4.11 / 4.12, Mitesh 11-Dec 20:55 / 20:58): Customs master – ICEGATE Bill of Entry and Shipping Bill copies read from the invoice mailbox, checks A–E on clearing / freight / transport / CFS bills. Migration **058_v48b.sql** (runs by itself: tables customs_doc, customs_file, customs_ref, invoice_customs_link, customs_backlog_run; settings customs_master and customs_unit_ports; mail_intake status CUSTOMS). **One new service in the compose file: `customs-reader`** (folder customs-reader/ of the zip, Python 3.12 + pypdf 7.1.1; internal only – no port published; about 100–300 MB of memory; its image runs the reader's own test at build). The app gets `CUSTOMS_READER_URL: http://customs-reader:8090` in the compose file – **no .env change**. Oracle unchanged (package v3.9, views v1.38). See section 3f.
- v48a (Decision Log 3.96 – 4.08, Mitesh 09-Dec 23:07 "Finalized"): sign-in starts on Home with clean lists, Users View and role removals approved by a second Admin, SoD warnings, Department ↔ cost centre master, every supplier invitation approved by a second Finance user, Where it is now, ISD GSTIN for GSTR-6A, Pre-loaded suppliers tab (hourly, last transaction date). Migration **057_v48a.sql** (runs by itself: role_grant removal columns, table department_cost_centre, supplier_case.preload_id, table preload_snapshot). **No .env change, no package change, Oracle unchanged** (package v3.9, views v1.38; the last transaction date reads view V01 XXDK_AP_PORTAL_INV_V, already granted). Install v48a directly (it contains v48). Local PCs: the new restore-local.cmd replaces the old one (it is in the zip).
- v47 (Decision Log 3.46–3.56, 3.58): migration 051 runs by itself. **Oracle:** package **v3.6** (`Queries\DK_AP_Portal_Supplier_Pkg_v3.6.sql`: PK7 first, then spec + body as APPS; I0, PK8, PK9; then the EBS_TEST comparison AP1–AP4 – new `apply_prepay`) and views **v1.37** (`Queries\DK_AP_Portal_Oracle_Views_v1.37.sql`: V54 payment schedules, V55 prepayment applications, V56 open prepayments; VA60–VA63 as XXDK_PORTAL). Without v3.6 an advance becomes an "Apply in Oracle" task; without v1.37 the GST hold read-back, the advance list on a bill and the application read-back stay empty. No new .env setting. New settings (Masters › Settings): `advance_control`, `gstr2b`, `recon`. New roles to grant (two Admins): **Tax team (GST)** for the 2B upload, **AVP / VP Finance**, **Auditor** (only with Valid until). Masters › **Stores contacts** to fill per OU / location.
- v46j: migration 050 (index_item.supplier_by); two npm packages for e-mail files (mailparser, @kenjiuno/msgreader) are fetched while building from registry.npmjs.org as before. No Oracle change (package v3.5, views v1.36a). No new .env setting.
- v46h: migration 047 and **views v1.36a** (`DK_AP_Portal_Oracle_Views_v1.36a.sql`, needed only for the monthly closure reminder; v46h1 adds migration 048). POs older than `po_months` (24) from the PO date are not shown. **At go-live:** Masters › Settings › `po_reminders` – set `ageNotice.enabled`, `reapproval.enabled` and `closure.enabled` to true.
- v46e: package **v3.4a** (`DK_AP_Portal_Supplier_Pkg_v3.4a.sql`, spec + body as APPS; I0, PK3, PK5) and the one-time `DK_AP_Portal_View_Comments_v1.0.sql`; Admin › Oracle connection shows whether Oracle has the package and views this portal needs. Migration 044 runs by itself. Bills sent by AP go in a batch per OU every 15 minutes (setting `oracle_batch`); without v3.4 in Oracle they go one by one.
- v46d: pre-check **DK_AP_v46d_PO_Address_PreCheck_v1.0.sql**, then views **v1.34** (PART v1.34: V48 PO_PARTY_V, V49 LOCATION_V; VA50–VA51 as XXDK_PORTAL). Migration 043 runs by itself. PO copies: a print already submitted is collected every minute; the bill read-back and the copies run separately.
- v46b: views **v1.33** (PART v1.33 only, then VA45–VA49 as XXDK_PORTAL), package **v3.2** (REFERENCE_1 / 2 left empty), setting po_contacts.qc per OU. Migration 042 runs by itself.
- v46a: views **v1.32** (Queries\DK_AP_Portal_Oracle_Views_v1.32.sql: PC37–PC40, PART v1.32 – V09 / V10 re-created, V40–V44 new – then VA40–VA44 as XXDK_PORTAL). Setting `po_attachment_supplier_categories` (default `["To Supplier"]`). Migration 041 runs by itself at start-up.

## 3f. Customs master (v48b, Decision Log 4.11 / 4.12)
1. **Compose file.** The release's `deploy/docker-compose.yml` already has the `customs-reader` service and the app's `CUSTOMS_READER_URL`. On a server that uses its own compose file (UAT: `/opt/dkap/deploy/docker-compose.yml`, build context `../repo`), add the same block before `app:` and the line under the app's `environment:`:
   ```yaml
     customs-reader:
       image: dkap-customs-reader:${RELEASE:-r1}
       build: { context: ../repo/customs-reader }      # release file: ../customs-reader
       restart: unless-stopped
       mem_limit: 768m
   ```
   ```yaml
         CUSTOMS_READER_URL: http://customs-reader:8090
   ```
   and add `customs-reader: { condition: service_started }` to the app's `depends_on`.
2. **Start everything** – not only the app: `docker compose up -d --build` (a deployment that runs `up -d --no-deps app` does not start the reader).
3. **Check:** `docker compose ps` shows `customs-reader` running (healthy after about 30 s); `docker compose logs customs-reader` shows `customs-reader 1.0 (v48b, pypdf 7.1.1) listening on 8090`. In the portal: Invoices › Customs master › Intake and backlog (Admin) → Reader **Running**.
4. **Memory:** `free -h` on the server – the reader needs about 300–500 MB free (limit 768 MB).
5. **Mailbox:** nothing new. ICEGATE mails in the invoice mailbox (INTAKE_MAILBOX) are recognised by sender and subject (Masters › Settings › customs_master) and moved to the folder `Customs processed`. UAT: Mitesh's Outlook rule redirects them to aptestho@dorfketal.com – switch it on after this step.
6. **Past copies (once):** copy the past ICEGATE mails into a folder `ICEGATE backlog` of the same mailbox (not the Inbox), then Admin › Customs master › Intake and backlog › Start reading the folder. PDFs on disk can be uploaded there instead (100 at a time).
7. **Ports per unit (check E, optional):** Masters › Settings › customs_unit_ports, e.g. `{"722": ["INNSA1","INBOM4"], "1801": ["INAJM6","INMUN1"]}`. Empty = only the dates are checked.

## 3g. Portal e-mail through Microsoft Graph (v48c, Decision Log 4.16)
From v48c every portal e-mail (login codes, set-password links, notices) is sent through Microsoft Graph as `MAIL_FROM` with the same
app registration as the invoice mailbox. There is no SMTP setting any more (IT ends the relay in Jan-2027).
1. **`.env`:** remove the `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `SMTP_TLS` lines; add `MAIL_FROM=aptestho@dorfketal.com` (UAT; PROD: the PROD portal mailbox). `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID`, `GRAPH_CLIENT_SECRET`, `INTAKE_MAILBOX` stay as they are. `MAIL_LOG_ONLY=false`.
2. **Compose file:** in the app's `environment:` remove the six `SMTP_*` lines and add `MAIL_FROM: ${MAIL_FROM:-}` (the release file already has it).
3. **Check (sends nothing):** `docker compose exec app node dist/src/mailCheck.js` → `OK Microsoft sign-in`, `OK Mail.Send present`, `OK sender mailbox reachable`.
4. **Test mail:** `docker compose exec app node dist/src/mailCheck.js <your e-mail>` → arrives in your Inbox; the copy is in Sent Items of the portal mailbox.
5. **Replies and bounces:** the portal mailbox now also receives replies to portal mails, out-of-office answers and bounces. The intake moves them to the folder `Portal replies` (created by itself) – they never reach the Indexer. A new mail with an invoice is read as before.
6. **One reader per mailbox:** only one portal (UAT *or* a local PC) may read the same mailbox; on a PC keep `INTAKE_MAILBOX` empty in `deploy\.env` while UAT reads it.
7. **Secret expiry:** Masters › Settings › `mail_intake` › `secretExpires` = the secret's expiry date, even when intake is off: the same secret sends every portal e-mail; Admin is warned 30 days before (Administration › Oracle connection › Invoice mailbox).

## 3h. v48d settings and Oracle views v1.39 (Decision Log 4.18 / 4.19 / 4.21)
- Migration 060 runs by itself: it renames the OU 722 display name to "Taloja / Mumbai" (ou_location, list of OUs, employee Unit "Taloja"), adds the settings below and the tables for the daily My work mail.
- Oracle: run `Queries\DK_AP_Portal_Oracle_Views_v1.39.sql` as APPS (one CREATE OR REPLACE VIEW of V13, READ-ONLY; EBS_TEST first, then PROD), then VA68 – VA70 → V139_VALIDATION.xlsx. The portal's About page asks for views v1.39 until it is run.
- Masters › Settings (AP Finance, maker-checker):
  - `ap_unit_contacts` – the AP e-mail address of each unit (ORG_ID 722, 102, 1193, 1499, 1801), named in e-mails about that unit. Empty = "the Dorf Ketal AP team" with no address.
  - `supplier_visible_from` – "2026-04-01": suppliers see no Oracle invoice, advance or PO dated before it.
  - `supplier_validate` – `{"maxTries": 2}`: "Validate my details" before submitting (runs only once `kyc_provider` is enabled).
  - `work_digest` – `{"time": "10:00"}`: the one daily My work mail (IST).
  - `gst_paid_digest` – `{"time": "19:00"}`: the one daily "Paid while not in GSTR-2B / GSTR-6A" mail (IST).

## 3i. v48f – tracker items and bank reconciliation (Decision Log 5.55zh, 23-Dec)
If v48f was never installed (UAT, 25-Dec), follow 3j instead: it installs v48f and v48g together.
1. **Oracle first, on EBS_TEST** (Oracle team, as APPS): `Queries\DK_AP_Portal_Oracle_Views_v1.40.sql` (READ-ONLY views V60 – V69, save VA71 – VA76 as V140_VALIDATION.xlsx) and `Queries\DK_AP_Portal_Supplier_Pkg_v4.0.sql` (PK17 before, then PART 1, I0, PK18; save as PKG40_VALIDATION.xlsx). Until they are run the portal works as before: the new cards and the ageing report fall back to the portal's copy, BRS stays off. About the portal shows "needs package 4.0 / views 1.40".
2. **Migration 062** runs by itself at the start (new role EXIM_TEAM, BRS tables, settings). It also marks the backlog of PO copies before go-live as SKIPPED (no bulk print, tracker row 25).
3. **Bank statement inbox:** create the folder (`sudo mkdir -p /opt/dkap/brs-inbox && sudo chown 1000:1000 /opt/dkap/brs-inbox`), or set `BRS_INBOX_DIR` in `.env`. The H2H copy from the statement server 172.20.8.29 writes the Kotak / Citi / JPM files there; the portal moves each file it read to `done/`.
4. **Passwords** (Citi statement PDFs, SMBC attachments): Mitesh types `BRS_PDF_PASSWORD_CITI`, `BRS_PDF_PASSWORDS_CITI_OLD` (comma-separated) and `BRS_ATTACHMENT_PASSWORD_SMBC` into `.env` himself. Never in a document, a mail or the zip.
5. **Mailbox folder** "Bank statements" in the invoice mailbox (Outlook rule for the HSBC / SMBC / ICICI / DBS redirects); the portal moves read mails to "Bank statements – read". Real bank mails on UAT only during the test period.
6. **BRS stays off** (`Masters › Settings › brs` enabled = false) until UAT. Before switching it on: fill `brs_activities` (Receivables activity and receipt method per unit and kind), check the two seeded accounts (Kotak CC 63011, Citi CC 35013) in Masters › Bank accounts, and name the item owners in Masters › BRS owners (maker-checker).
7. `docker compose up -d` after the update; then check About the portal and `docker compose logs app | grep -i brs`.

## 3j. Installing v48f and v48g together (25-Dec) – v48f was never installed
v48g is built on v48f and contains all of it. Install **only the v48g zip**; this section replaces the steps of 3i (they are repeated here in order). Migrations 062 (v48f) and 063 (v48g) run by themselves, one after the other, at the first start.

**A. Before (UAT server, IT + Mitesh)**
1. Note what runs now: About the portal → version (v48e) and Oracle versions (package 3.9, views 1.39).
2. Backup of the portal database (section 5): `docker compose exec -T db pg_dump -U dkap -Fc dkap > /backup/dkap_before_v48g_$(date +%F).dump`. Keep the v48e image tag for the rollback (step E).

**B. Oracle on EBS_TEST first (Oracle team, as APPS; nothing for PROD before Mitesh has read the results – cutover items 68 / 71 / 73)**
3. Views v1.40 (v48f): `Queries\DK_AP_Portal_Oracle_Views_v1.40.sql` – PART v1.40, then VA71 – VA76 → `V140_VALIDATION.xlsx`.
4. Views v1.41 (v48g): `Queries\DK_AP_Portal_Oracle_Views_v1.41.sql` – PART v1.41, then VA77 – VA84 → `V141_VALIDATION.xlsx`. Read-only views only (V70 – V77).
5. Package v4.1: `Queries\DK_AP_Portal_Supplier_Pkg_v4.1.sql`. It carries everything of v4.0, so **v4.0 is not run separately**. Run PK17 (v4.0 checks, BRS) and PK19 (v4.1 checks, AR APIs) first – STOP and send the result if a row is missing – then PART 1 (spec + body), I0 (both VALID), PK20 (= 4.1 (25-Dec-2026)) → `PKG41_VALIDATION.xlsx` (PK17 / PK19 / I0 / PK20 as sheets).
6. Oracle set-up needed before AR goes on (Finance / Oracle team, EBS_TEST now, PROD at cutover): deduction activities per unit with their document sequences (item 71), DK_AP_PORTAL with the Receivables (DKCIPL AR User) and Cash Management (DKCIPL CM User) responsibilities and adjustment limits at least the highest portal approval limit, reconciliation rate type 1001 on every FC receiving account (item 72), Oracle team told about the clearing program for multi-unit lines (item 73).

**C. Portal (UAT server, IT)**
7. Copy `DK_AP_Portal_R1_v48g.zip` and check its MD5 against the one in the delivery message. Unzip over `/opt/dkap` (section 6) and build / start: `cd /opt/dkap/deploy && RELEASE=r1 docker compose build && RELEASE=r1 docker compose up -d`.
8. Watch the start: `docker compose logs app | grep -i -E "migrat|error"` – expect migration 062 then 063 applied. About the portal: v48g, package 4.1, views 1.41 (or "needs package 4.1 / views 1.41" until step B is done – the portal works as before until then; BRS and AR stay off).
9. v48f server items (from 3i): bank statement inbox `sudo mkdir -p /opt/dkap/brs-inbox && sudo chown 1000:1000 /opt/dkap/brs-inbox` (or `BRS_INBOX_DIR` in `.env`); Mitesh types `BRS_PDF_PASSWORD_CITI`, `BRS_PDF_PASSWORDS_CITI_OLD` and `BRS_ATTACHMENT_PASSWORD_SMBC` into `.env` himself (never in a document, mail or zip); mailbox folder "Bank statements" for the redirected HSBC / SMBC / ICICI / DBS mails. v48g needs **no new .env entry, port or service**.

**D. Settings, roles and masters (Mitesh / AP Admin / AR Head, maker-checker)**
10. Roles (Administration › Users and roles, a second Admin approves): EXIM Team (v48f); AR team for Priyesh and Ashwin; AR approver for Anita; AR Head for Mitesh; Sales HOD(s) for KPI deductions; Supply Chain for LD deductions. The page warns when one person holds AR team with AR approver / AR Head.
11. BRS (v48f, `Masters › Settings › brs` stays **off** until UAT): fill `brs_activities`, check the accounts in Masters › Bank accounts (BRS), name the owners in Masters › BRS owners.
12. AR masters (Masters, requested by the AR approver / AR Head, approved by the other): **AR receipt methods** (each account × unit), **AR deduction activities** (TDS per FY, IGST / CGST / SGST TDS, bank charges, rounding, KPI, LD per unit – the EBS_TEST ids now, PROD ids at cutover), **AR approval limits** (Anita INR 10,000 as on PROD today, other currencies as agreed – AR Head requests), **AR miscellaneous receipt rules** (the Water Division row is seeded with the EBS_TEST activity 12003 / CCID 5805057 – check for PROD), **AR UTR rules per bank** (five generic rules seeded; add bank rules from the sample files), **AR sales persons**.
13. `Masters › Settings › ar_receipts` stays **off** (`enabled` false). Switch it on for UAT only after steps B and 12; set `go_live` to the first bank date the portal should take. Each bank account gets the UTR rules only after its own EBS_TEST load test: AR receipts › Daily control › Switch on (AR Head, with the evidence).
14. `Masters › Settings › bg_control`: `letterNext` = the next return-letter number of the AP tracker (DKCL/RTN/BGnnn) before the first return; `abgForAdvanceFrom` and `holdFrom` stay empty (off) until AP has loaded the existing guarantees (Bank guarantees › Excel upload, a second AP user approves) – then set both to the go-live date.

**E. Check, and roll back if needed**
15. LOCAL-TEST.md v48f steps 1 – 15 and v48g steps 1 – 16 on UAT.
16. Rollback: `docker compose down`, start the v48e image tag, restore the backup of step 2 (`pg_restore … --clean`). Oracle objects need no rollback: views v1.40 / v1.41 and package v4.1 only add (v48e never calls them); if needed the Oracle team re-runs package v3.9 PART 1.

## 3p. v48l (31-Dec) – BRS-only roles, set-up review fixes, sales persons by rule, grouped menus (Decision Log 5.99zzzz5 – 5.99zzzz14)

v48l is v48k1 plus the UAT changes tracker rows 63 – 65 (finalized by Mitesh 31-Dec 16:52, 21:06 and 21:12; build asked 21:13). It needs Oracle **views v1.47** (one new read-only view V84, no package change). Migration 067 adds the two BRS roles and the sales person rule tables, moves open BRS items to the BRS roles, drops the per-account receipt methods from the BRS activities setting and adds the GL account column of AR deduction activities.

**A. Oracle (EBS_TEST first)**
1. Toad as APPS: `Queries\DK_AP_Portal_Oracle_Views_v1.47.sql` – PC0 first (every row OK; any MISSING = stop and send the sheet), then PART v1.47 with F5: 1 view, 1 grant, 1 comment.
2. VA99 as APPS, VA100 – VA101 as XXDK_PORTAL → sheets of `Queries\V147_VALIDATION.xlsx` (Queries\ only – customer names). Note the time Toad shows for VA100. VA101 shows where the rule file's "warehouse code 441" (IOCL Haldia) sits.

**B. Portal (UAT)**
3. Backup (`docker compose exec -T db pg_dump -Fc …` to `~/dkap-uat-before-v48l-<date>.dump`, chmod 600); tag the running images v48k1.
4. Deploy (GitHub deploy-uat). Migration 067 runs by itself. Then `docker compose ps` – recreate the customs-reader by hand if it shows a sha256 (`docker compose up -d --no-deps --force-recreate customs-reader`). About shows v48l, 067_v48l, package 4.2, views 1.47 ("needs views 1.47" until step A is done – only the sales person of invoices needs V84).
5. **Roles** (Administration › Users & Access › Users and Roles, a second Admin approves): BRS Preparer to the people who load statements, work the BRS queue, keep charge rules and prepare the monthly BRS; BRS Reviewer to the person who signs the monthly BRS. One person cannot hold both (refused). AP Finance and AP Manager now only **see** the BRS pages. Then Masters › Bank Reconciliation › **BRS Owners**: re-pick owners from BRS Preparer / BRS Reviewer / EXIM Team users.
6. Masters › Bank Reconciliation › **BRS Activities** (own page now, no receipt methods – those are only in Masters › AR Receipts › AR Receipt Methods): pick the activity of each charge kind per unit.
7. Masters › AR Receipts › **AR Sales Persons** and **AR Sales Person Rules**: upload `Claude outputs\DK_AP_AR_Sales_Person_Rules_First_Load_v1.0.xlsx` (Upload rules (Excel)); a second AR approver / AR Head approves the load – it adds the sales persons and replaces the rules. The old Oracle-salesperson rows of AR Sales Persons can be ended.
8. AR receipts › **Invoice Sales Persons**: the AR team confirms the invoices no rule covers or whose rules disagree; only then are they in the statements.

**C. Check** – LOCAL-TEST.md v48l steps 1 – 12 and the test case guide v1.2.
Rollback: image tag v48k1 and the backup of step 3; views v1.47 only add (v48k1 never reads V84). Roles BRS_PREPARER / BRS_REVIEWER stay in the role table (unused by v48k1); open BRS items moved to them by migration 067 can be moved back with the backup.

## 3o1. v48k1 (30-Dec) – install v48k1 instead of v48k

Same steps as 3o (views v1.46 already PASSED on EBS_TEST, V146_VALIDATION.xlsx); About shows v48k1, 066_v48k. Changes: sales person employee picked on the form when Oracle has none; ended Oracle users' AR limits count outside PROD; system activities left out.

## 3o. v48k (30-Dec) – review of v48f – v48j1: no pop-ups, lists from Oracle, employee master linkage (Decision Log 5.99zzzz1 / 5.99zzzz2)

v48k is v48j1 reworked against the portal standard (claude/DK_AP_v48k_Review.md, finalized by Mitesh 30-Dec 17:57). It needs Oracle **views v1.46** (5 new read-only views, no package change). Migration 066 only adds columns and rewrites two setting descriptions.

**A. Oracle (EBS_TEST first)**
1. Toad as APPS: `Queries\DK_AP_Portal_Oracle_Views_v1.46.sql` – PC0 first (every row OK; any MISSING = stop and send the sheet), then PART v1.46 with F5: 5 views, 5 grants, 5 comments.
2. VA93 as APPS, VA94 – VA98 as XXDK_PORTAL → sheets of `Queries\V146_VALIDATION.xlsx` (Queries\ only – full bank account numbers).

**B. Portal (UAT)**
3. Backup as before (`docker compose exec -T db pg_dump -Fc …` to `~/dkap-uat-before-v48k-<date>.dump`, chmod 600); tag the running images v48j1.
4. Deploy (GitHub deploy-uat). Migration 066 runs by itself. Then `docker compose ps` – recreate the customs-reader by hand if it shows a sha256. About shows v48k, 066_v48k, package 4.2, views 1.46.
5. Administration › Oracle connection › **Lists of values** › Run now. The run detail shows `views_v146` with counts (bank accounts, receipt methods, salespersons, AR limits, activities) and `ar_receipt_methods` (rows added from Oracle). Before v1.46 is run each new list says "views v1.46 not run" and the masters that use it refuse a value ("the Oracle list is not loaded yet").
6. Masters › **AR receipt methods**: one row per BRS account and unit, "Set by: Oracle (nightly)". Masters › **AR approval limits** is now a read-only page: Anita's Oracle limit next to her login; you as AR Head.
7. Masters › Settings › **BRS activities (Oracle)**: pick the activity of each charge kind per unit (the five units' values are in DK_AP_v48k_Review / BRS_CHARGE_ACTIVITY_CHECK RA1); leave receipt methods empty unless one account needs another method. **Advance % of PO payment terms**: add terms only if a PO's terms text has no %.
8. Masters › **AR sales persons**, **AR deduction activities**, **AR misc rules**: re-pick any row whose Oracle id was typed (Change → pick from the list).

**C. Check** – LOCAL-TEST.md v48k steps 1 – 14 and the test case guide v1.1.
Rollback: image tag v48j1 and the backup of step 3; views v1.46 only add (v48j1 never reads them).

## 3n. v48j1 (29-Dec) – expense roles in Change access (Decision Log 5.99zzzx)

Web fix only: Users › Change access now lists Expense masters (Finance), Travel Desk and Employee (expenses). Deploy as 3m (no migration – About still shows 065_v48j; version v48j1). Recreate the customs-reader if `docker compose ps` shows a sha256.

## 3m. v48j (29-Dec) – UAT test mailbox (Decision Log 5.99zzzv)

v48j is v48i plus the UAT test mailbox. Deploy it the same way (GitHub deploy-uat); migration 065 runs by itself. No Oracle object, .env entry, port or service. About shows v48j, 065_v48j, package 4.2, views 1.45.

1. After the deploy: `docker compose ps` – recreate the customs-reader by hand if it still shows a sha256 (as on 28 / 29-Dec).
2. Masters › Settings › **Mail (IT)** › *UAT test mailbox*: Switched on = yes, keep 7 days → a second Admin approves (IT setting). `mail_allow_to` keeps only the people who must get real mail (Mitesh, Amar).
3. Administration › **Test mailbox (UAT)** appears for Admins; mails to every other address show there and are not sent.
4. When testing is over: switch the setting off → the menu item goes, kept codes / links are wiped within the hour, mail to others is BLOCKED again. PROD ignores the setting.

Rollback: image tag v48i (tag the running images first, as in 3k), migration 065 only adds two columns and one setting.

## 3l. v48i (29-Dec) – expense claims to the OFFICE site (tracker row 57, Decision Log 5.99zzzq)

v48i is v48h plus one change: expense claims and employee advances load to the employee supplier's **OFFICE** pay site only. Install it instead of v48h, exactly as section 3k (same pre-check, views v1.45, package v4.2, migration 064 – v48i adds no migration, no Oracle object and no .env entry). About shows v48i, migration 064, package 4.2, views 1.45.

Before expenses are switched on: run the READ-ONLY query `DK_AP_Expense_Office_Site_Check_v1.0.sql` on PROD and have Master Data add an OFFICE pay site for every active employee supplier that has none, or their claims stop with "No OFFICE site" until Retry.

Rollback: as 3k (image tag v48g and the pre-v48h dump).

## 3k. v48h (28-Dec) – AR receipts from bank credit alerts (tracker row 55) and employee expenses stages 1 – 4 (row 56)
v48h is built on v48g (installed on UAT 28-Dec 17:21, 5.99zzzd). Install the v48h zip over it; migration 064 runs by itself at the first start. Decision Log 5.99zzzm. Everything ships **switched off**: `Masters › Settings › ar_alerts.enabled` and `expenses.enabled` stay false until the steps below are done.

**A. Before (UAT server, IT + Mitesh)**
1. Note what runs now: About the portal → v48g, package 4.1, views 1.43.
2. Backup of the portal database: `docker compose exec -T db pg_dump -U dkap -Fc dkap > /backup/dkap_before_v48h_$(date +%F).dump`. Keep the v48g image tag for the rollback (step E).

**B. Oracle on EBS_TEST first (Oracle team, as APPS; nothing for PROD before Mitesh has read the results)**
3. **Pre-check (READ-ONLY):** `Queries\DK_AP_Expense_PreCheck_v1.0.sql` X1 – X9 → `EXPENSE_PRECHECK.xlsx`. X1 must show all 16 columns – if one is missing, STOP and send the result. X6 gives the 436201 account per unit (step 12), X7 the GL journal category (step 12).
4. **Views v1.45:** `Queries\DK_AP_Portal_Oracle_Views_v1.45.sql` – PART v1.45 (one view V78, read-only), then VA90 – VA92 → `V145_VALIDATION.xlsx`.
5. **Package v4.2:** `Queries\DK_AP_Portal_Supplier_Pkg_v4.2.sql` – PART 1 (spec + body; carries v4.0 / v4.1), I0 (both VALID), PK21 (= 4.2 (28-Dec-2026)) → `PKG42_VALIDATION.xlsx`. Two changes only: load_invoice accepts EXPENSE REPORT; load_provision takes a journal category.
6. **Interface-load test (after step D on UAT or on the local desktop):** `Queries\DK_AP_Expense_Load_Test_v1.0.sql` – one portal claim per unit and one advance, then L1 – L5 (READ-ONLY) → `EXPENSE_LOAD_TEST.xlsx`; the GST journal test G1 after the first list.

**C. Portal (UAT server, IT)**
7. Copy `DK_AP_Portal_R1_v48h.zip`, check its MD5 against the delivery message, unzip over `/opt/dkap`, then `cd /opt/dkap/deploy && RELEASE=r1 docker compose build && RELEASE=r1 docker compose up -d`.
8. `docker compose logs app | grep -i -E "migrat|error"` – expect migration 064 applied. About the portal: v48h, "needs package 4.2 / views 1.45" until step B is done (the portal works as before; alerts and expenses stay off).
9. No new port, service or .env entry. The alert mailbox for UAT: either a folder of the UAT portal mailbox (set `ar_alerts.mailbox` empty and `folder` to that folder) or uploads of saved alert e-mails (AR receipts › Bank credit alerts). The PROD alert mailbox and Microsoft 365 Enhanced Filtering for Connectors are cutover item 75 (PROD only).

**D. Settings, roles and masters (maker-checker)**
10. Roles (Users and roles, a second Admin approves): **Expense masters (Finance)** for two Finance users; **Travel Desk**; the Tax team keeps **Tax team (GST_TAX)** for the monthly GST list. Employee sign-ins are made in step 13, not by hand.
11. Expense masters (Masters, requested by one Expense masters / AP Finance user, approved by another): check the seeded **grade map** (5.99zzzi / 5.99zzzj), **limits** (Travel Policy v2.0), **class A cities**, **mileage rates** and **expense types → GL account** (Concur 3b); pick the logins of the **special approvers** (mobile: Krishna Deshpande then Regit Gopi; goods shifting: Krishna Deshpande then Prashant Kale); **GST input accounts** per unit (AP Finance requests, the Tax team approves).
12. Settings (AP Admin, a second AP Admin approves): `expense_advance_account` – the full 436201 account per unit from pre-check X6; `expenses.gstJournalCategory` – the category the GL team picks from X7 (default DK EXPENSE PROVISION); `expenses.go_live` – first month taken.
13. **Employee file:** Expenses › Employee file and sign-ins › upload `Approval Matrix\Employee Master v2 28Dec2026.xlsx` (Expense masters user); read the report (10 without e-mail, 61 mobiles, 42 manager codes – HR to correct); a second Expense masters user approves the load. Then an Admin asks for the sign-ins of the pilot employees and a second Admin approves (set-password e-mail to the e-mail on record; on UAT only to `mail_allow_to`).
14. `expenses.enabled` true for UAT only after steps B and 11 – 13. `ar_alerts.enabled` true only after `ar_receipts.enabled` (v48g) is on and the alert folder exists; `requireAuthPass` stays false until item 75 is done in PROD.

**E. Check, and roll back if needed**
15. LOCAL-TEST.md v48h steps 1 – 18 on UAT.
16. Rollback: `docker compose down`, start the v48g image tag, restore the backup of step 2. Oracle: views v1.45 and package v4.2 only add (v48g never calls them); if needed the Oracle team re-runs package v4.1 PART 1.

## 4. Reverse proxy (example, nginx)
```nginx
server {
  listen 443 ssl; server_name <uat address>;
  ssl_certificate /etc/ssl/dkap.crt; ssl_certificate_key /etc/ssl/dkap.key;
  client_max_body_size 45m;     # 30 MB agreements (v46g)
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
`docker save dkap-portal:r1 dkap-db:16-pgaudit dkap-customs-reader:r1 | gzip > dkap_r1_images.tar.gz` (v48b: the reader image too), then on the server run `docker load < dkap_r1_images.tar.gz`.

## 7. Security settings in this release (TSD s.4, D36)
- Password: at least 12 characters, three character kinds, not the user ID, not one of the last 5; changed every 90 days.
- Login code: 6 digits, e-mailed, valid 10 minutes, 5 tries.
- Lock for 15 minutes after 5 wrong passwords; sign-out after 30 minutes idle; accounts not used for 90 days are disabled (checked every hour).
- Approvals: role grants need a second Admin; every master or setting change needs a second AP Finance user (D36, 19-Nov). Admin cannot also hold AP Finance, Approver or Master Data; in UAT only, `ADMIN_WITH_FINANCE=true` allows Admin + AP Finance (19-Nov). The setting is ignored when `APP_ENV=prod`. Users, roles and the audit trail are visible to Admin only.
- Every sign-in, change and approval is written to the audit trail with before and after values. From v45 every field change on bills, suppliers, masters and settings is also recorded by the database itself (old → new, who, from which address).
- From v45 the audit trail cannot be changed or deleted, and each row is sealed into a SHA-256 chain within about 20 seconds; Admin can verify the chain on the Audit page. Bills, suppliers, masters and settings are never deleted, only cancelled, ended or made inactive.
- Every record carries one reference: two letters + 8 digits (IN bills and notes, SP supplier registrations, BC bank changes, DC documents, …). Older numbers stay searchable as the former reference and are what Oracle already holds.
- The values are settings in the portal (Masters › Settings), changed with second-user approval.
- Login codes and links are never stored in the mail log when real e-mail is on (`MAIL_LOG_ONLY=false`).
- v48c: e-mail leaves through Microsoft Graph over HTTPS (TLS) with the app's client secret; the app is limited by IT to the portal mailbox. A copy of every portal mail stays in that mailbox's Sent Items.

## 8. For developers
```bash
cd server && npm ci && npm test          # 34 automated tests against a local PostgreSQL (DATABASE_URL)
npm run dev                              # API on :8080
cd ../web && npm ci && npm run dev       # pages on :5173, API proxied to :8080
```
