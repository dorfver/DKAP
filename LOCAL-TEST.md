# Run the portal on your own PC (local test version)

1. Install Docker Desktop for Windows (https://www.docker.com/products/docker-desktop/) and start it. It may need IT for admin rights and WSL 2.
2. Unzip DK_AP_Portal_R1.zip to a folder, e.g. D:\DKAP.
3. Double-click start-local.cmd. The first start downloads and builds for 5–10 minutes; later starts take seconds.
4. Two browser tabs open: the portal (http://localhost:8080) and the test mailbox (http://localhost:8080/dev/mail).
5. Set passwords: the mailbox holds three "Your Dorf Ketal AP Portal account" mails. Open each link and set a password (12+ characters, three of: lower case, upper case, digit, symbol).
   - admin.test@dorfketal.com – Admin (users, roles, audit trail)
   - admin2.test@dorfketal.com – second Admin (approves roles requested by the first)
   - fin1.test@dorfketal.com – AP Finance (requests master changes)
   - fin2.test@dorfketal.com – AP Finance (approves them)
6. Sign in: user ID + password, then take the 6-digit code from the test mailbox.

Try: as Admin add a user and request a role for them; approve it as Finance One (or Two). Request an employee change as Finance One, try to approve it yourself (refused), approve it as Finance Two, then see before and after in the Audit trail. Change an employee as Finance One, approve as Finance Two, see before/after in the Audit trail. Use a private browser window per user to be signed in as two people at once.

stop-local.cmd stops it (data kept); reset-local.cmd deletes all local test data.
Nothing here sends real e-mail. start-local.cmd does not connect to Oracle.

## With the Oracle read-back (package v11)
start-local-oracle.cmd starts the same local portal connected to EBS_TEST as XXDK_PORTAL (read-only). Your PC must reach 172.25.25.112 port 1531 (office network). It asks for the XXDK_PORTAL password and keeps it only in that window.
Then sign in as admin.test, open Administration › Oracle connection and click Run now on both jobs. Sign in as fin1.test to use the TDS check on the same page (e.g. site 1210708, Sec. 194(C), 2% → "Can be loaded").

## Creating a test supplier in Oracle (EBS_TEST)
There is no setting to switch on. Use start-local-oracle.cmd, and make sure the Oracle team has created XXDK_AP_PORTAL_PKG from DK_AP_Portal_Supplier_Pkg_v1.6.sql (spec and body VALID).
1. fin1.test invites the supplier; the supplier registers and submits (the e-mails are at /dev/mail).
2. fin2.test approves it (the inviter cannot).
3. A user with the Master Data role who neither invited nor approved it (grant the role in Users; a second Admin approves) opens Master Data › Ready for Oracle, runs the duplicate check and clicks Create in Oracle.
4. The request is checked every 30 seconds (setting oracle_supplier_poll_seconds) and ends as Active with the Oracle supplier number. On an error it shows Oracle error with the message; Retry after the cause is fixed.
5. Run PART 3 (C1–C3) of the package script on EBS_TEST.

Users created at first install (admin.test, fin1.test …) have no employee code. To use one of them as an advance requester or approver, an Admin links the employee in Users › Details (once; another Admin does it for their own user).


## Non-PO invoices (Release 3, from package v32; Oracle package v2.5)
1. Users: the Dorf Ketal person who approves needs the **Approver** (or Requester) role for the OU, and an employee code (Users › Details) so the GL proposal takes their cost centre. A second AP Finance user sends to Oracle (the approver cannot).
2. Supplier (an Active supplier, e.g. OB12): **Invoices › Submit invoice**. Attach the PDF, fill the header (invoice type, number, date, your GSTIN, the Dorf Ketal GSTIN / location, the Dorf Ketal person) and the lines (description, HSN / SAC, qty, rate, GST type and %). The checks run while you type; Submit when nothing fails.
3. Approver: **Approvals › My approvals** › open the bill › Approve (or Query to supplier / Reject with a note).
4. AP Finance: **Invoices › AP review queue** › open › **Accounting & tax**: Oracle supplier site (carries the TDS section), GL date (blank = today), natural account per line (company and location come from the Dorf Ketal GSTIN), Sec 17(5) tick, Oracle tax rates (blank = default CGST/SGST or IGST at the invoice rate; RCM: self-assessed rates). **Send to Oracle**.
5. The portal runs load_invoice → Payables Open Interface Import → Invoice Validation (checked every 30 s, setting oracle_invoice_poll_seconds). The bill shows the Oracle invoice id, validation status and holds; an error shows Oracle's message and **Save and retry** (a rejected group is corrected in place).
6. Round off: an invoice with a round-off needs the round-off account per OU in Masters › Settings › invoice_round_off_account.
Test data: see the v32 notes in the reply (OB12, Taloja, SAC 998311, ₹10,000 + CGST/SGST 9%).

## Approval & GL matrix (from package v33)
- Masters › Approval & GL matrix: 6,706 rows loaded once from Approval Matrix.xlsx (Taloja, Mundra, Dadra, Filtra-Lote, Ambernath and Filtra Thane [both Taloja OU 722], Dahej, Jamnagar) and Detention-Wowtruck.xlsx (value bands, up to 5 levels). Rows with "As per PO" / no 6-digit account / no approver were left out. Changes: Add / Change / Remove, approved by a second AP Finance user.
- Routing of a non-PO invoice: the matrix rows of the supplier (Oracle supplier number) in the OU of the Dorf Ketal GSTIN, band on the taxable value. One row: its approvers level by level. Several rows: the first approver picks the type of expense when approving (that sets the next levels and the GL). No row: the person the supplier named, with a warning to Finance.
- Approvers are matched to portal users by e-mail (login). An approver without a portal login shows "no portal login"; AP Finance can reassign the waiting level (Bills › Details › Reassign, reason required) or the Admin creates the user with the Approver role.
- AP coding starts from the matrix row; the account must be one of the supplier's matrix accounts (Decision 12).
- Test: add a matrix row for OB12 (supplier 33805, OU 722) with your test approvers' e-mails, then submit an invoice as OB12.

## Rest of the non-PO scope (from package v34)
Migration 018 runs by itself at start. Oracle package v2.6 is needed for credit notes, debit memos, advances and the provision journal.
- Credit / debit notes: the supplier picks Credit Note (Oracle CREDIT, negative, original invoice sent to India Localization) or Debit Note (Oracle STANDARD). A credit note dated after 30-Nov following the FY end of the original invoice (D12) first goes to the supplier: Accept without GST (taxable value only) or Reject. Reminder after 1 day, automatic rejection after 2 days (setting late_gst_reply_days).
- LD debit memos (Invoices › LD debit memos): AP Finance raises it (no GST, account <company>.611214); a second AP Finance user approves it in the AP review queue; the one who raised it sends it (Oracle DEBIT).
- Advances (Advances menu): the requester in Masters › Advance requesters raises it; the approver from that row approves; AP picks the Oracle site and sends it (Oracle PREPAYMENT, account from setting advance_prepay_account). Pay it with a Quick payment in Oracle. Ledger & ageing flags 90 / 180 days after payment.
- Out of office (Approvals › Out of office): the delegate (Approver role) sees and approves your bills; the chain records "On behalf of".
- Bill review: Documents tab (add a document later, checklist from Masters › Supporting-document checklist, M = blocks sending), Internal questions (Approvals › Questions to me), Oracle payments with UTR, TDS hint and Sec 393 code on Accounting & tax.
- Agreements & rate contracts, Agreement rates, Recurring bills, TDS Sec 393 codes: new Masters pages (second AP Finance user approves changes). A recurring schedule makes the bill on its day each month into the AP review queue.
- MSME 45-day tracking: Micro / Small bills with the pay-by date (invoice date + 45 days; D22, Tax to confirm).
- Month-end provision: Open the cut-off → AP main user confirms month closed → another AP Finance user reviews lines (remove with a reason, set missing accounts) and finalises → Send journal: one GL_INTERFACE group per OU (Dr expense / Cr provision liability, setting provision_liability_account per OU; only Mundra is filled). A GL user runs Journal Import for source DK AP Portal.
- Supplier menu: Payments & status (Oracle invoices, payments, UTR), My advances, Company documents (renewed certificates go to Finance).

## Tax / Finance answers (package v35, Mitesh 22-Nov)
- Late GST (D12) now covers every supplier GST document (invoice, debit note, credit note): a document of a financial year that reaches the portal after the cut-off goes to the supplier first (accept without GST / reject). Cut-off: Masters › Settings › late_gst_cutoff (FY 2025-26 = 30-Sep-2026; a year not listed = 30-Sep after the FY end). A credit note counts in the year of its original invoice; a correction keeps the date of the first submission.
- TDS Sec 393 codes loaded as signed off on 01-Nov (P2 item 9), for invoices dated from 01-Apr-2026; Accounting & tax shows the code of the chosen Oracle site (194(C) by the PAN 4th character).
- Advances: no Oracle site is pre-picked; AP Finance picks the site, i.e. the TDS section Oracle deducts.
- Provision liability: <company>.225406 for every OU.
- Dates fix: DATE values no longer shift one day on a server running on India time (also in the Oracle invoice payload).

## LD account (package v36, Mitesh 23-Nov)
- LD debit memo account = <company>.611214.9951.1201.211.<location>.00.0000.000 (setting ld_account_pattern). The New LD debit memo form asks for the Dorf Ketal location (only the supplier site's OU); a portal bill entered under "Against invoice" fills it. The account is shown before raising. Taloja Plant 11/103, Malad HO 11/101, Jamnagar 11/110, Dadra 12/104, Dahej 13/111, Lote 14/151, Mundra 21/105.

## LD against an invoice / PO or standalone (package v37, Mitesh 23-Nov)
- Invoices › LD debit memos: choose "Against an invoice / PO" (supplier → the invoice: portal bills approved / in Oracle and the supplier's invoices in Oracle; site, OU, location, invoice number / date and PO come from it; AP enters amount and reason) or "Standalone" (supplier + Oracle site + location).
- On a bill (AP review queue / Bills, AP Finance): card "LD debit memos" lists the LDs raised against it and has "Raise LD debit memo" with everything taken from the bill.
- Total LD against one invoice cannot exceed its taxable value (portal bill) or invoice amount (Oracle invoice: the read-back has no taxable split). Oracle invoices have no PO number / location in the read-back: AP types the PO and picks the location.

## LD location from the invoice GSTIN (package v38, Mitesh 23-Nov)
- LD against an invoice: the Dorf Ketal GSTIN / location is taken from the invoice and cannot be changed – portal bill: the GSTIN and location it was billed to; Oracle invoice: org + inventory org + location of its GST lines (Oracle view V26 XXDK_AP_PORTAL_INV_LOC_V, script DK_AP_Portal_Oracle_Views_v1.26.sql). An Oracle invoice with no GST lines (or before V26 is created): AP picks the location and the LD shows a WARN check for the approver.
- Standalone LD: AP picks the Dorf Ketal GSTIN / location.

## Month-end provision: Journal Import by the portal (v39, Mitesh 23-Nov)
- Needs Oracle package v2.7 (Queries\DK_AP_Portal_Supplier_Pkg_v2.7.sql). "Send journal to GL" now loads GL_INTERFACE and submits Journal Import under DK_AP_PORTAL's GL responsibility (DKCIPL GL Manager). The journal is imported unposted; GL posts it.
- "Check Journal Import" shows per OU: group, request, rows left in GL_INTERFACE, journal, status (Unposted / Posted), reversal period, Dr / Cr. "Run Journal Import again" appears only for an OU whose submit failed.
- Supplier Payments & status: a validated, unpaid advance (Oracle status UNPAID) shows as "Approved, awaiting payment".

## v40 (Mitesh's review 23-Nov, Document1)
- Every table scrolls inside the page with its header kept in view; long lists show 50 rows at a time (Page 1 of N).
- Every form has Cancel. Leaving a page with a half-filled form (menu, tile, browser Back, Sign out) asks: Stay and save, or Cancel the transaction and leave.
- Approval & GL matrix: the Excel rows are removed (migration 023); rows are added in the portal from lists only - supplier from Oracle, GL values, approvers = portal users with the Approver role (name and e-mail from the user), type of expense = the GL account's name. Run Administration > Oracle connection > Lists of values once so the Oracle supplier and site lists are loaded.
- Document checklist as in the prototype: 9 expense groups, each defined by its GL accounts (Masters > Expense groups); the bill's account picks the group.
- Agreements: type / billing basis, value cap, booked to date and invoices, Expired flag.
- Recurring bills: page as in the prototype (this month's status, Generate bill); a schedule is set up only from an agreement; GL account picked segment by segment.
- TDS Sec 393 codes: Oracle section picked from the Oracle list; page titles name the entry being changed.

## v41 (prototype screens, Mitesh 23-Nov)
- Advances: New advance request as in the prototype - against a PO (open POs of the supplier read from Oracle) or an agreement, needed-by date, reason, proforma / quotation (mandatory), ABG reference, "Checks before you submit" and a Submit card with the route. Purpose is gone from the requester master (migration 025). AP: Advance requests with the tabs AP check / To pay / With approvers / All; My advance requests in the same columns.
- Bills: the prototype filters (status, dates, invoice or vendor; portal ref, location, OU, vendor, type, expense type, matching, approver, due) and columns (reference, due date, matching status, approval status with the current approver).
- Submit invoice: upload first - one or several files; each is checked and submitted on its own "Check invoice details" page (image on the left), then the next one opens. Discard takes a file off the list.

## v42 (AI reading, line references, product split, Indexer – Mitesh 24-Nov)
- Migrations 026 (reading, line references, split parts) and 027 (Indexer). `npm i` once in `server` (new: mupdf, zxing-wasm, exceljs).
- AI is off until both are set: `ANTHROPIC_API_KEY` in `.env` (AP-UAT workspace key, secure channel only) and Masters > Settings > `ai_reading` → `"enabled": true`.
  Without them the portal still reads the signed e-invoice QR and the PDF text layer. Administration > AI reading service shows key, spend against the cap ($50/month) and every call.
- Submit invoice (supplier): each file is read in the background (QR → PDF text → AI for scans). The check page fills in; main fields show
  VERIFIED · QR or a CONFIRM tick (R4) – submit is blocked until the non-QR main fields are ticked. "Show the reading" opens the reading in the page.
  New header fields: PO number (all invoices, R7), e-way bill, ack no / date, currency and supplier country (imports), Dorf Ketal stamp reference (R8b).
  Each line has "Refs": DK sales / GST / custom / commercial invoice no., import reference (BL / AWB / Bill of entry / consignment / job / container), LR, vehicle, e-way bill,
  employee code, traveller, period (month), pass-through. Second bill for the same DK sales document or LR → warning.
- AP review > Accounting & tax: "How the account was built". Freight line with a DK sales document → V21 / V22 → business lines → product, split by value sold
  (export → client 1211 if set, else 1201; not found → 9951 with a note). Employee on a line → that employee's product / client / cost centre.
  "Split the line" / "Use the proposed accounts"; parts must add up to the line. Oracle gets one line per part with its share of the GST (last part takes the rounding) – test TC-INV-06 on EBS_TEST before UAT.
- Indexer queue (new role Indexer; AP Finance too): add e-mailed / scanned invoices (one file each), the portal reads them; the indexer checks the flagged fields
  against the image, links the portal supplier (matched by GSTIN or name) and continues to the same bill form; the bill follows the normal checks and approvers
  (source E-mail). Imports / suppliers not in the portal: "Confirm for AP" with supplier, country, invoice no., date, currency, total, PO number (R7).
  Reject needs a reason; Skip hides an item for 4 hours. Same file twice is refused. Reading mailboxes directly (Graph, D30) comes with Email intake.
- Agreements: the reading service also reads agreements (PDF, scans, .xlsx rate contracts) – the Agreements pages built on it come in v43.

## v43b – Agreements first (Mitesh 24-Nov: "send agreements first")
- Install: stop-local.cmd, unzip over the old folder (keep deploy\.env if you have one), start-local.cmd. The new tables (migrations 028–031) are created
  automatically when the portal starts; nothing to run by hand.
- AI reading on this PC: create deploy\.env with one line `ANTHROPIC_API_KEY=` followed by the key (the same key as anthropic_key.txt; never send the file),
  start-local.cmd, then sign in as Finance › Masters › Settings › ai_reading → change "enabled": false to true and save (second Finance user approves).
  Administration › AI reading service then shows "Key set". Without the key, "Enter by hand" works and invoices are read from the QR and PDF text only.
- **Invoices › Agreements & rate contracts** (AP Finance, CFO read-only), as in the prototype:
  - List: in force / drafts & waiting for approval / all; validity flag (expired, renewal due, open-ended), booked to date, value cap, % used, bills.
  - **+ New agreement**: choose the file (PDF, scan, .xlsx rate sheet). The portal reads it (AI must be switched on – see v42) and opens a draft:
    pick the Oracle supplier (suggested from the name read) and the OU, check every field against "Open the file", correct, **Save draft**.
    "Enter by hand" works without AI. Long files: the first 8 and the last 6 pages are read (schedules with fees sit at the end – Travel Plus).
  - Draft → **Confirm** (maker) → a **second AP Finance user Approves** (or Sends back with a reason). The maker cannot approve.
  - Detail: facts bar (supplier, type, period + renewal alert, owner / OU, booked / cap), **Billing by period** for monthly agreements
    (Booked / In process / Billed twice / Not received / Due / Future), agreed charges (with their own dates, fixed quantity, % and at-actual) or
    the rate card (search all rows), bills booked – portal bills plus Oracle invoices of the same supplier and OU dated in the period, marked
    "Oracle (by period)" (decision 10a), versions, View agreement (the file).
  - **Amend**: a new version as a draft (same maker-checker); on approval it replaces the old one, which is kept with its bills; recurring schedules move to it.
  - The agreement's own **account** (all nine segments, checked against the cross-validation rules) is used by the month-end provision for months not billed.
- **Invoices › Bills not received**: monthly agreements with a month not billed after the 15th of the next month (setting agreement_chase_day).
- **Invoice-vs-agreement check (C3)** at submission and in AP review: each line is matched to an agreed charge or a rate-card row – rate above the agreed rate,
  charge outside its own dates, fixed quantity × rate, GST rate different from the rate card, the month already billed → WARN with the amount; a line that is
  **not an agreed charge** (Aruna overtime, bus) → WARN "not an agreed charge", not added to the agreement (decision 10d). Tolerance: setting agreement_rate_tolerance_pct (0.1%).
  Rates in another currency are not converted by the portal: the check says which rule applies (agreement's rule, else the invoice's rate – decision 10c).
- Masters › Agreements / Agreement rates are no longer in the menu (replaced by the page above).
- Defaults Product 9951 / Client 1201 / Cost centre 211 / original location apply only to the debit-note accounts 611201 / 612605 (and LD); other accounts get no default cost centre (Mitesh 24-Nov 15:47).
- Also in this drop (built after v42): Accounting pending page and proposed / final accounting per line; provision from saved accounts; Oracle cross-validation
  rules on every account (V28); Product list limited to the 21 products; reading prompt fixes from UAT round 2.
- Test on UAT: read Aruna, Indev addendum 4, Adani tank, Sanvi, Rego (.xlsx) and Travel Plus; confirm and approve with two users; submit the Aruna
  invoice GST/AE/26-27/042 and check the agreement lines on the check page (day rates PASS; overtime and bus WARN).

## v43c – Debit notes on suppliers (decisions 10e–10i) and provision fix
- Migration 032 (created automatically at start). Oracle: create view **V29** from `Queries\DK_AP_Portal_Oracle_Views_v1.28.sql` as APPS, then VA29 / VA29b as XXDK_PORTAL
  (debit notes against Oracle invoices read their accounts, GRN match and GST from it; without V29 the user picks them and the note carries a warning).
- **Invoices › Debit notes on suppliers** (was LD debit memos; also "Raise a debit note" on a bill): reason LD / Price or rate difference / Quantity difference / Quality / Other.
  - LD: as before, no GST, <company>.611214.9951.1201.211.<location>.
  - Other reasons carry **GST at the original invoice's type and rate** (shown, not editable); standalone or original GST unknown → pick GST type and rate.
  - Account: original **non-PO** invoice → only its account(s), split the amount over them if it had several; original **booked against a GRN** →
    price 611201 / quantity 612605 with 9951 / 1201 / 211 / original location (changeable); quality / other on a GRN invoice and standalone → pick the full account.
    Every account is checked (all segments in the lists, cross-validation rules, product / client / cost centre / location not 0 on expense accounts).
  - Total of debit notes against one invoice cannot exceed its taxable value (Oracle invoice: its amount).
  - Maker raises, a second AP Finance user approves in the AP review queue, the maker sends to Oracle: DEBIT memo with negative CGST / SGST (or IGST) lines and the original invoice number (as TC-INV-07).
  - The supplier sees approved debit notes on its invoice (Oracle and payment card): number, reason, amount, GST, total.
- Month-end provision: a month of a monthly agreement billed directly in Oracle (V01, supplier + OU + month) is no longer provisioned; if Oracle cannot be read the line says "Oracle not checked".

## v43d – fixes from Mitesh's review of v43b (24-Nov 16:24)
- Masters › Settings: a list setting (e.g. ai_reading) is edited in a larger box and saved as JSON. Before, `"enabled": true` was refused with
  "This setting holds a list of values". Change only true / false or a number; keep the quotes, commas and braces.
- Users and roles › Add user: the Create button says why it is greyed out. User IDs must be @dorfketal.com addresses – for testing use e.g.
  sharda.test@dorfketal.com (locally every mail goes to the test mailbox). Roles can be ticked in the same form (with OUs per role); each role
  is still approved by the second Admin (Waiting for approval).
- V29 created on EBS_TEST (VA29 passed 24-Nov 16:24): debit notes against Oracle invoices read the original's accounts, GRN match and GST.
- Suppliers: the lists of values a supplier can read are limited to city / HSN / SAC / state (before: any list, incl. other suppliers, employees and agreements). Test: a supplier sees no other supplier's bills, documents or Oracle payments.

## v43g – Mitesh's review of v43e (Document2, 24-Nov 18:43) and the "do it now" items

Start with `start-local-oracle.cmd` as before; migration 033 runs by itself. Oracle team: run **DK_AP_Portal_Oracle_Views_v1.29.sql**
(PC30 first, then V01 re-created with the voucher number and the new V30; VA01b, VA17, VA19, VA24, VA30 saved as V129_VALIDATION.xlsx).
Until V01 is re-created the portal still works; the voucher number shows "read from Oracle tonight".

1. **Account picker** (agreement, recurring, debit note): click Account, type 6121 – the list opens and 6121xx comes first.
2. **Agreement form** in five sections; each agreed charge has its own account (starts as the agreement's, "Change" per charge).
   A bill line that matches a charge is proposed that charge's account.
3. **Billing by period** shows the last 12 months, this month and the next 3 (inside the agreement period), 8 per row, with a legend.
4. **Agreement detail**: equal fact cards, terms as a list, bills full width.
5. **Users › Change access**: one form with details, OU access and a role × OU grid (green = has, blue = add, red = remove, amber = waiting).
   Save sends **one request**; Waiting for approval shows one row per request with "Approve all" / "Reject" (reason required).
6. **Header** shows each role once.
7. **Masters › Advance requesters › Add**: pick Taloja – Location lists only Taloja's locations (Jamnagar, Malad HO, Taloja).
8. **Change request view**: OU name and employee / approver names next to the codes.
9. **New advance request**: OU names; every Oracle supplier with a site in the OU ("· Oracle" = not on the portal);
   Against = Purchase order / Agreement / **Non-PO** (PI number and PI file if there is one).
10. **Invite supplier › Existing**: search by number, PAN **or name**; the Oracle sites are listed; a site whose GSTIN state differs from
    its address (e.g. Mumbai site with a 33… GSTIN) blocks the invite and its approval: correct it in Oracle first.
    The invitation review now shows the Oracle data (company, MSME, GST and Oracle sites, bank, DK-only fields from the site) **before** approval.
11. **Supplier › Registration › Add a GST site**: State first, then City from the Oracle list; Save, then Upload the certificate
    (it now uploads); the saved site shows as "Saved, not sent yet" with Continue.
12. **Debit note against an invoice with P IGST 0%**: the note carries IGST 0% (CGST + SGST 0% for intra-state) and the original invoice number;
    an LD shows "No GST on this document". In Oracle: Voucher number and GL date instead of the invoice id; the "Sent to Oracle" message goes once it is in Oracle.
13. **Save** on: debit notes, advance requests, every master form (recurring schedules, requesters, matrix …), invite supplier, add user,
    supplier invoice entry and the bill entry; each page lists "Saved, not sent" with Open / Delete. Attached files are not kept in a saved form.
14. **Before Send to Oracle**: V19 (AP and GL period open for the GL date) and V17 (GST accounts of the location) are checked; after validation the
    TDS card shows the TDS Oracle applied (V24).
15. **Direct Tax review** (Invoices menu, new role DIRECT_TAX – Admin grants it): foreign-supplier invoices wait for section / rate / treaty
    (treaty needs TRC and Form 10F); AP cannot send before it is confirmed; Form 15CA / 15CB recorded before payment. For Direct Tax team confirmation.
16. **Import of services**: when the supplier's Oracle site is flagged (V30, self-assessed tax in its India tax category), Send applies RCM IGST
    and the bill says so. For Tax team confirmation.
17. **Document expiry** (Vendor menu): certificates with a validity (LDC, TRC, Form 10F, quality, MSME declaration) – the supplier gives the
    valid-until date on upload; e-mails 30 days before and on expiry; the supplier uploads the renewed one under Registration.
18. **Indexer**: quick reject reasons, including "Dorf Ketal's own document … raise it as a Debit note on supplier"; a document whose seller
    is Dorf Ketal is flagged FAIL.

Not in v43g: the dashboard (last, as asked), and the AI cost vs Claude Console reconciliation (see the note in the reply).

## v43i–v43j (24-Nov 20:40–20:50)
- New sites of an existing supplier: site code gets the GST state when the city is already used by another registration (Wowtruck: MUMBAI-27, MUMBAI-27-194C).
- Existing Oracle supplier adding a GST site / unit: "Mandatory fields" checks only the new site (company, bank, contacts are in Oracle). After installing, open the request and press **Run checks again**, then approve.
- Supplier › Registration now shows "Your registration" read only: company, MSME, GST registrations, bank (masked), contact and documents.
- v43j: "Run checks again" no longer shows "Cannot read properties of undefined (reading 'toLowerCase')"; the page reloads with the new checks.
- v43k: Master Data › Retry after a cancelled / failed supplier-site import re-submits the import for the sites still NEW (no need to start the load again).

## Working on another PC (24-Nov)
Office PC: portal running → **backup-local.cmd** → copy the new file from the `backup` folder (e.g. to OneDrive).
Laptop (Docker Desktop, same zip unpacked): put the file in the `backup` folder → **restore-local.cmd** → **start-local.cmd**
(or start-local-oracle.cmd on VPN). Same test logins and passwords. The copy holds test supplier data and uploaded files: keep it on the
company OneDrive, do not e-mail it. A request waiting on Oracle continues when the laptop reaches EBS_TEST (VPN).

## v43l – Mitesh's review of the Wowtruck bills (Document1, 25-Nov 14:14)
1. **Submit invoice** looks like the prototype: dashed drop zone in a card, "Type of invoice" card, "Credit notes and supplementary invoices" card listing your booked invoices (or "No booked invoice to adjust yet").
2. **Taxable 0**: a value longer than the field (two vehicle numbers) made the checks fail silently. Limits raised, and any check error now shows in red above the form.
3. **References on freight bills**: DK export invoice (DPRE/…, MPRE/…, DHPRE/…) goes to Sales document; shipping bill (S/B NO) and bill of entry (BE NO) to Shipment document; container no. (ISO check digit) to its own field; Wowtruck's job / voucher numbers (EXP/MUM/…, EXEM/…, MTPT/…) are ignored; DK shipment ref …/M/26-27/… goes to Shipment document "Dorf Ketal shipment ref".
4. **Debit / credit note**: original invoice is a warning, not required.
5. **Duplicate** ("already booked") shows as a red banner on top with **Discard this file**.
6. **Dorf Ketal person** list: each person once (Taloja).
7. **Lines**: columns aligned, UOM and GST visible; line references in a 4-column grid.
8. **Rounding**: CGST and SGST rounded each (5739.00 = 4863.56 + 437.72 + 437.72), no extra round-off.
9. **DK GSTIN shared by several locations** (27AAACD3819P1ZB): the location named on the bill (Taloja / Lote …) is picked.
10. **SEZ unit** (Mundra / Dahej SEZ) bill without GST: sent to Oracle as IGST 0% (LUT). For Tax team confirmation.
11. **Approvers on the bill** ("1st Approver-Paris Sir, 2nd Approver-Manoj Puthran Sir"): the first name matching exactly one person is put in "Dorf Ketal person".
12. **Direct Tax review** only for foreign suppliers (no Indian GSTIN and foreign currency / country) or the case marked Import. Existing domestic bills were cleared at install.
13. **Required documents**: an LR copy attached as supporting counts for "Proof of delivery / LR"; AP can mark a document as "It is in the invoice file". POD is required because Masters › Document checklist says so: change it to warning-only there if you prefer.
14. **No approval matrix row** for the supplier: AP Review says "add it in Masters › Approval & GL matrix first"; then **Propose again from the matrix** on the Accounting tab (account, product, cost centre from the matrix / approver).
15. **GL date** in a closed AP or GL period is refused at once (field cleared with the reason) and on Save.
16. **Company segment** comes from the GSTIN / location and cannot be changed (all account pickers).
17. **LOV**: type 624208 and press **Tab** – the highlighted value is taken.
18. **Bills tab**: OU filter shows OU names; Approver filter lists everyone on the approval chains.
19. **Agreements**: Choose file(s) – pick the Inward, Outward and Export sheets together; one draft, each rate tagged with its file; "File 2 / File 3" buttons to view them.
20. **Master Data**: the "Retrying the failed step" note goes once the step moves on; city "Mumbai City" makes MUMBAI site codes.

## v43m – Mitesh's replies on v43l (25-Nov 14:56)
1. **Direct Tax review** only for foreign suppliers of **services**: a line with a SAC (99…) or with no HSN. A bill whose lines all carry a goods HSN does not go to Direct Tax (confirmed by the DT team).
2. **Accounts from the matrix only**: no matrix row for the supplier in the OU → AP cannot save accounting or send; the natural account list shows only the supplier's matrix accounts.
3. **Unregistered supplier**: the Dorf Ketal location the supplier picks sets the company and location (hint on the field).
5. **Total check**: when the total worked out from the lines differs from the total printed on the bill (as read), a yellow warning shows on the submit page.
4. **Import shipment**: "504346/M/26-27/0098" → Shipment document "Dorf Ketal import shipment no. (Oracle)" = M/26-27/0098, and new field **Consignment no.** = 504346. Lines already saved are split at install.

## v43n – Dorf Ketal numbers checked in Oracle (Mitesh 25-Nov 19:53 "finalized")
First run `Queries\DK_AP_Portal_Oracle_Views_v1.30.sql` on EBS_TEST (as APPS: re-create V21, create V31–V35 and grants; VA checks as XXDK_PORTAL). Without the new views the checks below say "could not be checked in Oracle now".
1. **Reading** (N1, N2): DK GST invoices EXP/26130057, DOM/… are kept as the sales document (not dropped as Wowtruck job numbers); "1st / 2nd Approval Person" names fill Dorf Ketal person; OSP challans TCHN/… and commercial invoices …EXP/26-27/… are read too.
2. **Checks before submit – "DK references"**: every number on a line is looked up in Oracle in all five units:
   - found → green (document, unit, date; for a shipment: supplier, PO, receipt);
   - not found → warning **only on freight / C&F / import type bills** (matrix rows), with "Did you mean …?" when two digits are swapped (EXP/26310057 → EXP/26130057, Dahej);
   - "/1" revised invoices match with or without;
   - cancelled custom invoice (FPRE/26-27/0002) → warning "CANCELLED";
   - no shipment number but a container or BL / AWB → "Found from container … import shipment M/26-27/0098 – please confirm";
   - export S/B or BL → checked against the custom invoice (warning if it belongs to another one; S/B entered late, so warnings only);
   - OSP challan → LR / vehicle on the bill against the move order, where Oracle has them.
3. **AP review – "Expected cost in Oracle LCM"** (AP only): per line, the LCM expected amount for this supplier and the line's DK documents, next to the billed taxable value and the difference.
4. **Approval matrix row from LCM** (L2): when several matrix rows fit a bill, the LCM expense type picks the row (also on "Propose again from the matrix"). Mapping in Masters › Settings › `lcm_matrix_map` – loaded with the Wowtruck matrix types; **check "Transportation from Factory to Origin Port" → "Freight Export"**.

## v44 – Controls, usability and payments (Mitesh 26-Nov 14:48 "build all three")
Migration 037 runs at start. No Oracle view change.

**Controls**
1. **Invite code (item 1).** Invite a supplier, open the link: a 6-digit code is e-mailed first; the password is set only with it ("Send a new code" if it expired). Staff set-password links are unchanged.
2. **Foreign supplier (item 3).** Invite supplier › "Foreign supplier (our team fills the form)" › Vendor onboarding › *Fill in the form*. Domestic or import = Import: tax ID optional, no PAN / GST / MSME steps, bank = account, SWIFT, IBAN, bank name and address, company registration certificate (optional). Submit; a **second** Finance user approves as usual.
   **Oracle test on EBS_TEST (promised):** let Master Data create it – check in Oracle that the supplier has no PAN / GST registration, the site is in the supplier's country, the bank account carries SWIFT / IBAN, and the TDS type is Foreign.
3. **Paid KYC checks (item 4).** Vendor onboarding › a submitted case › **Verification** tab. While no provider is connected (setting `kyc_provider` enabled = false) each item shows "Manual" – *Record manual check*. Each item is checked once; a return / re-submit checks only changed items; *Run again* counts towards `maxCallsPerCheck`.
4. **Not an invoice (item 6).** Upload a file the reader marks "not a supplier document": red banner, Submit blocked; *Discard* or attach it as supporting.
5. **GSTIN not approved (item 9).** A bill whose read GSTIN (same PAN) is not an approved registration of the supplier – or still waiting for approval – cannot be submitted; it stays a draft.
6. **Agreement variance (item 13).** Setting `agreement_variance` = WARN (now). Change it to `{"mode":"BLOCK","blockAbovePct":5}` (maker-checker): a rate more than 5 % above the agreement blocks the bill.
7. **MSME master update (item 8).** A Micro / Small supplier whose Oracle MSME field does not say so: on submission a task goes to Amar Varma (My work › MSME master updates); the bill carries on. It closes itself when Oracle shows MSME, or *Mark done*.

**My work (item 7)** – menu › My work. Owners come from Masters › **Work owners** (seeded from your table by name; pick each person's portal login once they are users – maker-checker). Department HOD master, employee master has *Reporting manager (employee code)* and *E-mail* (load them). SLAs: setting `work_sla`.
- Reminder on the due day, level 1 when missed, level 2 two working days later (Mon–Sat). Check e-mails in the dev mail page.
- *Reassign* (owner, escalation receiver, AP Manager, Admin) only to a user with the same role; audit trail action WORK_REASSIGNED.
- Grant **AP Manager** to Rajesh Sankaran (Users and roles – CFO and Direct Tax can now be granted there too; that was refused before).

**Usability** – every main list (Bills, AP queue, My approvals, My invoices, Vendor onboarding, Master data, Masters, Users, Audit, Indexer, Direct Tax, Document expiry, Agreements, Advances, Accounting pending, Payments, My work): click a header to sort, filter under each header (`>1000`, `10..20`, `=X`, `!X`, `2026-11`), Advanced filter, Saved views (this browser), Date range chip, Clear, Columns, totals, ⬇ Excel (.xlsx). First two columns stay put when scrolling sideways.
S2 menu search (Enter opens the first match) and section icons · S5 source markers QR / PDF / AI / TYPED on the internal bill head (supplier view unchanged) · S6 a field that depends on another is grey with "Pick … first" (masters; supplier invoice: approver after the location) · S9 bill lines one row each, ▸ opens the references in a grey row.

**Payments** – bill › *Oracle and payment*: invoice amount, TDS (from Oracle), debit notes, paid, balance and each payment (date, number, amount, UTR, balance after, payment advice). Supplier › **Payments**: one row per payment with the invoices / TDS it settled; *PDF* (print page – Save as PDF) and *Excel* payment advice.

## v44a – look and feel (Mitesh 26-Nov, finalized 23:36; v44b 23:44: sign-in page footer "Dorf-Ketal Chemicals India Limited")
Migration 038 adds the user's theme. No Oracle change.
1. **Sign-in page (Option C):** green to grey with the triangle stripes, the Dorf Ketal logo on a white plate at top left, "Dorf Ketal Supplier Portal", the sign-in card at the right a little above the bottom, milex ("Our brand") at the foot of the card. Same for forgot password, login code, set password and change password. On a phone the card sits under the title.
2. **Top bar:** ☰ button, DK logo plate, "AP Portal" for Dorf Ketal users / "Supplier Portal" for suppliers, name and roles, 🎨 theme switch, Sign out.
3. **Menu:** an icon bar. Point at it – it opens over the page (sections with their pages, search, Expand all); move away – it closes. Click ☰ – it stays open and the page moves right (button turns dark); click ☰ again – back to icons. The choice is remembered in the browser.
4. **Themes:** green (default for everyone) or blue (the earlier colours) with 🎨 Switch to blue / green; same screens. The choice is saved for the user (try another browser – it follows). Page area white, darker text, light table header with a coloured line under it.
5. Phone: no icon bar; the menu is the scrolling row as before.

## v45 – one reference per record + audit trail lock (Mitesh 27-Nov "build v45 = references + audit-trail lock")
Migration 039 renumbers every record and locks the audit trail. Oracle: package **v3.0** (Queries\DK_AP_Portal_Supplier_Pkg_v3.0.sql) fills REFERENCE_1, REFERENCE_2 and EXTERNAL_DOC_REF on AP_INVOICES_INTERFACE; the portal works with v2.9 too (the extra fields are then ignored).
1. **References:** every record shows a 10-character reference – IN bills / credit notes / DK debit notes / LD / advances, SP registrations, BC bank changes, EM e-mails, AG agreements (with version), PV provision runs, MC master changes, AR access requests, SN sanction matches, MT MSME tasks, QA internal questions, DC documents, RB recurring schedules, OO out-of-office, KV KYC checks. Old test records are renumbered; search by the old number still finds them ("former reference"), and Oracle keeps the old number for bills already sent.
2. **Oracle invoice:** send a new bill; in Oracle (or Queries\DK_AP_Portal_Reference_Recon_v1.0.sql, READ-ONLY) Reference 1 = portal reference, Reference 2 = approver code, External document reference = "Portal IN…; submitted by …; approved by …; sent by …". Provision journal batch name carries the PV reference and maker / approver.
3. **Audit trail:** Audit page › **Verify audit trail** (Admin) → "Chain intact", number sealed. Changing a master (e.g. employee department) shows a ROW_UPDATE line with old → new and the approver as the user.
4. **No deletes:** removing a department HOD now ends it (status ENDED) instead of deleting it. Bills, suppliers, masters, settings cannot be deleted in the database.
5. Locally the portal still runs as the database owner. The server set-up (INSTALL.md 2a) runs it as `dkap_app` and adds pgaudit.

## v46 – PO / GRN / invoices and PO copy (Mitesh 27-Nov 15:50 "Finalized"; Decision Log 3.24 / 3.25)
Migration 040. Oracle: views **v1.31** and package **v3.1** (includes v3.0 of v45). Nothing of v45 had been run yet, so the steps below are **v45 and v46 together, in this order**.

**A. Oracle team (EBS_TEST)**
1. Run `Queries\DK_AP_Portal_Reference_Recon_v1.1.sql` **R4 and R5** (READ-ONLY): no DK code or data may already use AP_INVOICES_ALL.REFERENCE_1 / REFERENCE_2 / EXTERNAL_DOC_REF. Save as RECON_R4R5.xlsx. If anything is found, stop and send it.
2. `Queries\DK_AP_Portal_Oracle_Views_v1.31.sql`: run **PC36** first (expect 4 rows; else send it and skip V39), then **PART v1.31** as APPS (V09, V10 re-created; V36–V39 new; GRANTs), then **VA09–VA39** as XXDK_PORTAL → V131_VALIDATION.xlsx.
3. `Queries\DK_AP_Portal_Supplier_Pkg_v3.1.sql`: **PP7** (READ-ONLY, XXDK_POENGGYN source), then **PART 1** as APPS (spec + body; replaces v3.0 – do not create v3.0 separately), then **I0**.
4. Add the six PO print programs to each DK_AP_PORTAL Payables responsibility's request group (INSTALL 3e).
5. **PP8 / PP9**: print one approved PO of a portal test supplier, open the URL from PP9 on the portal server – it must download a PDF.

**B. IT (UAT server)**
6. v45: `APP_DB_PASSWORD` and `PG_LOG_DIR` in `deploy/.env`, log folder owned by uid 70 (INSTALL 2a), then `docker compose build && docker compose up -d` (pgaudit database image).
7. v46: route from the portal server to the EBS web tier (dkoracledev:8010); `ORACLE_WEB_URL` only if needed (INSTALL 3e).

**C. Mitesh (portal + EBS_TEST)**
8. v45 check: send one non-PO bill to Oracle, then `DK_AP_Portal_Reference_Recon_v1.1.sql` **R0 / R1**: Reference 1 = portal reference, Reference 2 = approver, External doc ref = "Portal IN…; submitted by …". Audit page › Verify audit trail → "Chain intact".
9. Settings: `po_contacts` (Stores per OU, Tax, buyer fallback), `portal_go_live` (e.g. today for the test).
10. Test POs / GRNs on EBS_TEST, cases A–I as listed on 27-Nov (portal test supplier OB10 or OB12, Pay on Receipt site; supplier invoice number in Packing Slip and on the receipt's India tax screen; deliver and run Pay on Receipt unless the case says otherwise; **do not edit or validate the ERS invoices** – that is part of the test):
   - **A** 1 line qty 100, one GRN for 100 → auto-link, all checks pass; key the ERS → Done.
   - **B** qty 200, two GRNs 120 + 80 with the same packing slip → both GRNs auto-linked; two ERS invoices, AP keys -A and -B (shown only once both exist).
   - **C** qty 100 at ₹100, bill at ₹105 → Price check; AP: Debit note (611201) or "Oracle is wrong" → buyer e-mailed; the fix closes by itself after the PO is revised.
   - **D** qty 1,000, GRN 997, bill 1,000 → Quantity WARN (0.3% ≤ 0.5%); AP: Adjustment (612605).
   - **E** qty 50, GRN 50, then Return to Vendor 5 → Oracle's RTV debit memo listed on the bill.
   - **F** qty 10, received **not delivered** → "Waiting for delivery to stores"; Stores e-mail after 5 days (po_contacts).
   - **G** need-by in the past, Note to Vendor "LD will be applicable after 2 weeks @1% per week, max 5%", late GRN → LD WARN with the amount; Debit note.
   - **H** PO with no GRN yet → supplier saves a draft; e-mail "GRN ready" once the GRN is posted; then submits.
   - **I** import supplier, PO in USD, Bill of Entry number in Packing Slip → AP confirms the GRN (TC-3.7).
   Send the PO, GRN and ERS invoice numbers; Invoices › Purchase orders shows each PO with its GRNs, portal bills and copies.
11. *(v46a replaces 11–12, see below)* Supplier: My POs & GRNs → PO → **Bill this PO**. Save a draft before the GRN (no submit); post the GRN → e-mail "GRN ready" within 5 minutes → submit.
12. AP: Invoices › **PO bills** → open the bill: confirm GRN, decide checks (Accept / Debit note / Adjustment / Oracle is wrong / Return to supplier – only for GST type, invoice number, GSTIN), key in Oracle what "What AP keys on the ERS invoice" shows (Invoice Num, Invoice Received Date, Description starting with the IN reference), validate; within 5 minutes the bill shows Done and the supplier sees "Accepted by Dorf Ketal". My work shows only the AP stages.
13. PO copy: approve (or revise) a PO of the portal supplier → within 15 minutes Invoices › **Purchase orders** shows the copy DC… DONE and the supplier gets the e-mail with the PDF attached; the existing automailer to DK people is unchanged. A new portal supplier gets its open POs printed once. 3 failed tries → My work "PO copy could not be printed".
14. Invoices › **ERS not claimed**: ERS invoices of portal suppliers on/after go-live with no portal bill after 15 days.

Not in v46: advance application on PO / non-PO bills (v47, 3.24 Q8); the portal never updates AP_INVOICES_ALL – AP keys the three fields (3.24 Q5).

## v46a – PO screens as the prototype (Mitesh 27-Nov 19:19 "finalized"; Decision Log 3.27)
Same logic as v46; the screens are rebuilt to the prototype. Migration 041. Oracle: views **v1.32** (package stays v3.1). Run v46 steps 1–10 and 13–14 first if not done yet; v46 steps 11–12 are replaced by 6–9 below.

**A. Oracle team (EBS_TEST)**
1. `Queries\DK_AP_Portal_Oracle_Views_v1.32.sql`: **PC37–PC40** as APPS (READ-ONLY; gate entry tables, attachment grants, attachment categories on POs, freight / FOB lookups). Send them if a pre-check does not give the expected result, and stop.
2. **PART v1.32** as APPS (V09 / V10 re-created with more columns; V40 gate entries, V41 PO attachments, V42 attachment files, V43 PO people, V44 PO header; GRANTs).
3. **VA40–VA44** as XXDK_PORTAL → save as **V132_VALIDATION.xlsx** (with the time VA43 / VA44 take).

**B. Mitesh (portal settings)**
4. Masters › Settings: `po_attachment_supplier_categories` = the attachment categories a supplier may see (default `["To Supplier"]`; take the list from PC39). Quotation comparative statements and other internal categories must not be in it.
5. A DK Requester's employee code (Masters › Users, e.g. P01109) must be the PER_ALL_PEOPLE_F employee number: that person then sees, under Invoices › Purchase orders, the POs where they prepared, requested or approved the requisition, created / bought or approved the PO, or are the requester on a PO distribution.

**C. Test (cases A–I of v46 step 10)**
6. Supplier: **My POs & GRNs** – one card per PO with filters; **Open PO** → tabs Header & terms · Lines & delivery schedule · Receipts (GRN, gate inward) · Invoices & advances · Attachments (only the supplier categories; the PO copy).
7. Supplier: **Submit invoice** → upload → on the check page "Invoice against" = **Dorf Ketal PO**, PO number, then on each line the **PO line** (fills description / rate / HSN / UOM) and the **GRN** (or "Let the portal pick"). No GRN yet → **Save as draft**; the GRN-ready e-mail comes within 5 minutes; My invoices → the draft → **Continue the draft** → Submit. My invoices has a **Type** filter (PO / non-PO); a PO bill opens with tabs Details · Invoice PDF · 3-way match · Checks · History.
8. AP: **AP review queue** / **Bills** – **Type** filter (PO invoice / Non-PO) and **Matching** (Review required / Matched / No PO); PO bills come straight to the queue, MSME first. Open the bill → **3-way match** tab: grid PO / Receipt / Bill per line, Open match analysis (on the page), GRN links (Confirm / Change), one card per issue with **Accept** and **Ask** (a choice only where more than one outcome applies, the suggested one pre-selected; comment needed), **Accept all LOW**, the **LD proposal** (accepting raises the LD debit note for a second AP Finance user). Price / quantity debit notes are raised the same way. **Accounting & tax** is read-only from Oracle.
9. Decision panel: **Approve** = Released (nothing is loaded into Oracle – Oracle already has the ERS invoice); with open issues a comment is needed. Then Details › **In Oracle** shows, per ERS invoice, what AP keys (Invoice Num, Invoice Received Date, Description) and what Oracle has now; after keying and validation the bill moves to **Validated** (trail Submitted › AP review › Released › Validated › Paid). **Reject** / **Query supplier** as for non-PO bills.
10. Invoices › **Purchase orders** (AP and DK Requester): filters PO, vendor, dates, OU, ship-to, status, buyer → the same 5-tab PO page (AP sees all attachment categories and can print the PO copy now). **ERS not claimed** stays under Invoices.
11. Gate entry: a receipt whose India Receipt DFF **ATTRIBUTE6** holds the gate entry number links to it (Receipts tab "Gate inward"); ATTRIBUTE12 (invoice amount) and ATTRIBUTE14 (invoice date) and the gate entry's supplier invoice number help the GRN scoring.

Not in v46a (to confirm with Mitesh): PO **revision history** card and **Inspection / Warranty** fields on Header & terms (prototype) – they need a view on the PO archive tables / the DFF that holds them; columns not in the DK_EBS_* files yet.

## v46b – performance, REFERENCE_1/2, PO copy only, OPM quality step (Mitesh 29-Nov 12:42 "finalized"; Decision Log 3.29)
Migration 042. Oracle: views **v1.33**, package **v3.2**, recon **v1.2**. Replaces v46a steps 4 (attachment setting) and the VA42–VA44 checks.

**A. Oracle team (EBS_TEST), as APPS**
1. `Queries\DK_AP_Portal_Oracle_Views_v1.33.sql`: run **only PART v1.33** at the end of the file (drops V41 / V42, re-creates V43 / V44, creates V45 / V46 / V47, with GRANTs).
2. As XXDK_PORTAL: VA45–VA49 → **V133_VALIDATION.xlsx** (each must come back in seconds; note any that does not).
3. `Queries\DK_AP_Portal_Supplier_Pkg_v3.2.sql`: PART 1 (spec, then body) in place of v3.1 → I0 (both VALID). PP7–PP9 need not be repeated.

**B. Mitesh (portal)**
4. Masters › Settings › **po_contacts** › `qc`: the QC e-mail per OU (722, 102, 1193, 1499, 1801). Stores / Tax / buyer fallback as before.
5. (Optional) **po_match** › `qcWaitStatuses` (default `["Awaiting_QC_approval"]`): lot statuses that mean "waiting for QC".

**C. Test**
6. Purchase orders as a DK Requester (employee code on the login): the list opens in seconds and shows only their POs (last 24 months + open).
7. PO page: the Attachments tab shows only the PO copy.
8. OPM (case J): a GRN on PO 11536513 (org 501 Taloja Plant) with the lot left at Awaiting_QC_approval → bill › Details › In Oracle shows "Waiting for quality", Checks shows "quality (lot QC)", QC gets an e-mail every day; after QC accepts the lot the bill moves on.
9. Discrete (case F): a PO to e.g. 505 Taloja Engineering, GRN received only → "Waiting for delivery to stores", Stores e-mail after 5 days.
10. LD (case G, PO says only "LD Applicable"): the LD panel shows the PO text with "no rate given: AP to decide"; AP enters the amount.
11. Non-PO bill to Oracle (only after step 3): `Queries\DK_AP_Portal_Reference_Recon_v1.2.sql` R0–R3 and **R6** (no row: REFERENCE_1 / 2 empty); External Doc Ref = "Portal IN…; submitted by …".

## v46d – screen and control fixes (Mitesh 30-Nov "upto 17, finalized for v46d"; Decision Log 3.32)
Migration 043 (new master Department HOD by OU + cost centre; PO copy "last try"). Oracle: views **v1.34** (two new read-only views) after a pre-check. Point 18 (batch send to Oracle every 15 minutes) is the next version.

**A. Oracle team (EBS_TEST), as APPS**
1. `Queries\DK_AP_v46d_PO_Address_PreCheck_v1.0.sql` PC1–PC4 → **V46D_PRECHECK.xlsx**. PC1 must list PO_HEADERS_ALL.BILL_TO_LOCATION_ID and the 10 HR_LOCATIONS_ALL columns (they are not in the DK_EBS extracts). If not, stop and send the file.
2. `Queries\DK_AP_Portal_Oracle_Views_v1.34.sql`: PART v1.34 (V48 PO_PARTY_V, V49 LOCATION_V, with GRANTs); then VA50–VA51 as XXDK_PORTAL → **V134_VALIDATION.xlsx**. Until this runs, the PO page shows ship-to as before.

**B. Mitesh (portal)**
3. Masters › **Department HOD**: one row per cost centre (employee master cost centre) and OU; leave the OU empty when the same HOD covers that cost centre in all OUs. A row for one OU wins over the all-OUs row. The old "by name" list stays in use only where no row matches.
4. Masters › Work owners › Change: rows seeded from your 26-Nov list now say "From your list: <name> – no portal login yet" until you pick the login.

**C. Test**
5. Menu: line icons with a short label; the page you are on is highlighted. Sign out and sign in again: Home opens (a link from an e-mail still opens its page).
6. Admin › Users: OU access and Roles columns are hidden (Columns chooser adds them back; user details still show them). Any date filter: `15-11-2026`, `11-2026`, `2026`, `01-11-2026..15-11-2026`, `>15-11-2026`. Scroll a wide list: the header stays above the frozen left columns.
7. Sanction screening: a list not downloaded / failed has its own **Retry this list** button. **Re-screen all suppliers now** shows "Re-screen running since hh:mm" and goes on if you leave the page. A supplier review page says on top when approval is held because the lists are out of date.
8. Bill review (AP queue and approvals): tick **Show invoice beside** – tabs on the left, decision panel and the invoice copy on the right; the choice is remembered on this PC. A bill whose last Oracle step failed shows Oracle's message and the step in a red box on top.
9. PO page › Header: **Bill to** (location, address, DK GSTIN) and **Ship to** (location, address); a line shipped elsewhere is marked on the Lines tab (needs step 2).
10. **Print the PO copy now** sends the print to Oracle at once; the message gives the request id and the PDF appears within a minute or two (the page refreshes itself). Copies not printed yet show tries, Oracle request, last try, next try and last error.
11. Approval matrix › Add: pick the 1st approver – the cost centre fills from their employee master (still changeable; theirs is first in the list).
12. Non-PO bill opened by AP (or "Propose again from the matrix"): Checks › Routing says "Re-checked on … by …" and which part of the matrix did not match (supplier, OU, value band, ended row, approver named).
13. Approvals › Waiting for approval › **Details**: employee code, department / cost centre, location, reporting manager and e-mail, login, valid until, held vs asked roles, SoD conflicts in red; approve or reject each role (a rejected role needs the reason), or Approve all as before.
14. Administration › AI reading service is visible to Admin only.
- v46d1 (30-Nov, after V134_VALIDATION.xlsx): Oracle keeps city / state in the address lines (TOWN_OR_CITY and REGION_* are empty for DK locations), so the address is shown as Oracle holds it. A bill-to location that is not in the OU / GST master (e.g. Ambernath, R & D, Bay Area) shows the DK GSTIN only when its OU has one GSTIN; in OU 722 (three GSTINs) it shows "check the GSTIN on the PO copy" instead of guessing.
- v46d2 (30-Nov, laptop): the build fetches Debian packages over HTTPS (some networks block plain HTTP to deb.debian.org: "Unable to locate package libaio1t64" / exit code 100). Portal unchanged.
- v46d3 (30-Nov, laptop): npm downloads in the build are slower but steadier (4 at a time, longer timeouts, retries, one more try); fixes "npm error Exit handler never called" on an unsteady network. Portal unchanged.

## v46e – wrong requester, invoice beside (Option A), batch send to Oracle (Mitesh 30-Nov 22:43 "Finalized"; Decision Log 3.33)
Migration 044 (status "Routing to fix", wrong-requester count, MSME return flag, oracle batches; settings `wrong_requester` and `oracle_batch`).
Oracle: package **v3.4a** (`Queries\DK_AP_Portal_Supplier_Pkg_v3.4a.sql`; v3.4 + history inside the spec + pkg_version). Until v3.4 is created, queued bills are sent one by one as before.

**A. Oracle team (EBS_TEST), as APPS**
1. Create spec + body of `DK_AP_Portal_Supplier_Pkg_v3.4a.sql` (not v3.4). Then I0 (both VALID), PK3 (LOAD_INVOICE, SUBMIT_BATCH_IMPORT, SUBMIT_BATCH_VALIDATION, PKG_VERSION) and PK5 (3.4a). Then `DK_AP_Portal_View_Comments_v1.0.sql` (comments on the existing views; CM1). Admin › Oracle connection then shows package 3.4a and views v1.34 as OK.

**B. Test**
2. Master data › Ready for Oracle: open the approved supplier – the page shows (it was blank).
3. Bill review › tick **Show invoice beside**: decision bar on top of the left half (amount, status, buttons in one row, note), tabs and bill below it; the invoice fills the right half and stays as you scroll.
4. **Not mine**: as the waiting approver (My approvals › open the bill) click **Not mine – return to AP**, give the reason and, if you know, the right person. The supplier gets an e-mail; the bill shows in the AP queue as "Routing to fix".
5. As AP Finance open it: the Routing to fix box shows who returned it, why, the suggested person and how many wrong selections this supplier made in 90 days. **Send to this person** (level 1 = routed again from the matrix with that person). From the 3rd time in 90 days **Return to supplier – wrong requester** appears – not for MSME suppliers, unless listed in Masters › **MSME suppliers returned like non-MSME** (maker-checker). The supplier picks the right person and submits the same bill again.
6. Supplier › Submit invoice: after picking the Dorf Ketal location, the person on the supplier's last clean bill there is filled in; a person who is on none of the supplier's matrix rows gets a warning.
7. **Batch send**: AP › Send to Oracle now queues the bill ("Waiting for the next batch at hh:mm"); every 15 minutes the bills of each OU go in one group (`DKAPB-<batch>-<OU>`), one import and one validation; credit / debit notes too. **Send now (urgent)** sends one bill at once; advances always go at once. Oracle check: PK4 in the v3.4 file lists the batches. Settings › `oracle_batch` (minutes, or enabled false = every bill at once).

## v46f – portal version, About page, update note, TEST label (Mitesh 30-Nov 23:44 "finalized"; Decision Log 3.35)
Migration 045. Package v3.4a and the view comments as in v46e (Admin › Oracle connection and the About page show them).
1. Bottom right of every page (sign-in page too): `DK AP Portal v46f · built <date time> IST`. Click it (signed in): **About the portal** – version, release date, build time, server start, database update level, environment and, for Admin / AP Finance, the Oracle package and views versions. Also in the menu: My account › About the portal.
2. After signing in, each user sees once "Portal updated to v46f – what changed"; Close hides it until the next version.
3. Top bar: an orange **TEST** label (setting `portal_display.envLabel`).
4. At go-live (cutover): setting `portal_display` = `{"showBuildTime":false,"envLabel":""}` – only the version shows, no label. The release log starts then.
5. Each start of the portal writes PORTAL_STARTED with the version to the audit trail.

## v46g – portal copy of Oracle data, PO revisions, foreign addresses, saved invoices (Mitesh 01-Dec; Decision Log 3.36)

Before: views v1.35 run (V135_VALIDATION.xlsx OK). After the update: Admin › Oracle connection › **Full load now** (TEST only; on Production it runs at 01:00 IST).

1. **Copy of Oracle data** – Admin › Oracle connection › *Portal copy of Oracle data*: one row per part and OU; *Last runs* lists each run with its time. After the full load the line "Screens read the copy for" lists all four parts. Change a PO in Oracle (need-by date), wait 15 minutes, open the PO page: the new date shows. A run over 10 minutes shows in red and Admin gets an e-mail.
2. **PO under revision (DK user)** – open a PO in *Requires reapproval*: red card "revision N in progress" with each change (price, quantity, dates, new shipment, terms) against the approved revision.
3. **PO under revision (supplier)** – My POs & GRNs shows the approved revision only (no new lines, approved price / quantity); the PO copy is the approved one. A PO never approved does not show. Submit invoice on that PO: Submit is greyed with "PO is currently under revision and approval…"; *Save as draft* works. When the PO is approved again the supplier gets an e-mail to submit it.
4. **AP** – a bill on a PO under revision: 3-way match shows "PO revision waiting for approval"; Approve / release is refused. After 7 days the buyer (copy AP) gets a reminder, then every 7 days.
5. **Error names the line** – Accounting on a non-PO bill with an account not in the supplier's matrix: "Line 2: account 612208 – not in this supplier's approval matrix (allowed: …)".
6. **Agreement 30 MB** – AP Finance › new agreement with a 25 MB PDF: read. 35 MB: "The file is larger than 30 MB – split it or save it as a smaller PDF".
7. **Supplier ERS statuses** – supplier PO page › Invoices & advances: an ERS invoice not billed shows "Waiting for your tax invoice" with **Submit invoice for this GRN** (opens Submit invoice with the PO filled); then "With Dorf Ketal AP", "Accepted – due dd-mm-yyyy", "Paid on dd-mm-yyyy". The voucher number shows only from Accepted.
8. **Menu** – click a group: the heading turns white, the arrow turns, its pages slide open as tiles; clicking another group closes the first.
9. **Supplier outside India** – registration, GST sites step with country US: State is a list of 2-letter codes; ZIP 380002 refused ("US ZIP is 12345 or 12345-6789"); address line 1 "USA" refused. **Test supplier 33807**: Master data › Ready for Oracle › the case › *Address of the site outside India*: line 1 street, State TX, ZIP; Save address; then **Retry**.
10. **Saved invoices** – Submit invoice › check page › Save (non-PO): it lists under *Saved, not sent* on the Submit invoice page and in My invoices › Saved, not sent, with "File kept". Open: the file and the values come back. Reminder e-mail after 30 days; removed after 60.
11. **Duplicate check before creation** – Master Data › Create in Oracle runs the PAN / GSTIN / bank check again in Oracle itself; a new duplicate stops the creation and the duplicate table updates.

## v46h – POs older than 2 years leave the portal; notices and reminders (Mitesh 01-Dec; Decision Log 3.36 v46h)

1. **2-year limit** – a PO with a PO date more than 24 months ago (open or not) does not show: supplier My POs & GRNs, Submit invoice ("Not an open PO of yours…"), Purchase orders list and search (also by exact number), DK Requester's POs. Setting `po_months`.
2. **Open bill exception** – a bill already in the portal on such a PO (draft, with AP, released, waiting for Oracle) still opens its PO and 3-way match; the PO still does not show in the lists. Once the bill is closed the PO goes.
3. **Notices** (switch on: Masters › Settings › `po_reminders`, `ageNotice.enabled` true) – each morning after 09:00 IST: POs leaving within 30 days get the first notice, within 15 days the second: one e-mail per buyer, one consolidated e-mail per supplier on the portal, one summary per OU to AP Finance. Each notice once per PO.
4. **Reapproval** (`reapproval.enabled`) – Mondays after 09:00 IST: one e-mail per buyer with their POs under revision for 7 days or more; AP Finance of the OU gets a copy when a supplier bill waits on one of them.
5. **Closure** (`closure.enabled`; needs views v1.36a) – on the 1st after 09:00 IST: one e-mail per buyer with open POs of the last 24 months that are over 12 months old with no receipt for 12 months; AP Manager gets a count per buyer per OU. Nothing is ever sent about POs older than 24 months (v46h1).

## v46i – colour, supplier reading screens, e-mail and invoice mailbox, lane rates, unit names, site Retry (Mitesh 02-Dec 18:42 "finalized"; Decision Log 3.40–3.42)

Before: in `deploy\.env` add (values from IT; the secret only through the secure channel – type it yourself):
`GRAPH_TENANT_ID=…`, `GRAPH_CLIENT_ID=…`, `GRAPH_CLIENT_SECRET=…`, `INTAKE_MAILBOX=aptestho@dorfketal.com`. Sending stays in the test mailbox on this PC (port 25 to the relay is open only for the UAT server).
Oracle (EBS_TEST): package v3.5 (`Queries\DK_AP_Portal_Supplier_Pkg_v3.5.sql`, then I0, PK3, PK5 = 3.5).

1. **Colour (3.40)** – sign-in page starts in #02B176; menu and top bar #02B176 with white labels; Sign in button unchanged.
2. **Supplier upload (3.42 pts 3, 5)** – upload one or more invoices: each row shows "Reading…" with Check & submit greyed, then the button turns on; no reading panel, "Show the reading" or VERIFIED tags on the check page. A file that could not be read: the page asks to fill in the details.
3. **Saved invoice without file (pt 2)** – open WTEXPCR260041 (saved 01-Dec): the page asks to attach the file again; after Replace file, **Read again** fills the fields. Or delete it and upload again.
4. **Reading (pt 4)** – a digital PDF without e-invoice QR: invoice number, date, taxable, GST and total come from the PDF text (Indexer › Show the full reading › source PDF); AI still reads the lines. Disconnect the network for a minute while uploading: the row stays "Reading…" and the reading finishes once the network is back (tries again after 1, 3 and 6 minutes). Wowtruck0075: Dorf Ketal GSTIN / location = Taloja (bill-to PIN 410208), not left empty.
5. **Unit names (pt 6)** – as AP Finance: messages, lists and cards show Taloja / Dadra / Dahej / Lote / Mundra, no OU numbers or Oracle request / site ids ("supplier … has rows only in Mundra, not in Dahej"). As Admin or Master Data the ids still show where they did.
6. **What-changed note (pt 1)** – a supplier sees only the two supplier lines; a Dorf Ketal user sees the full note.
7. **Lane rates (pt 8)** – agreement AG00000002 (Wowtruck; correct it first: Active, period, OU). A Wowtruck non-PO bill › Details › Lines › **Lanes (transport rate card)**: e.g. From Ambernath, To Hyderabad, Vehicle 16 MT, Carrier Gajanan Good, Trips 1 › Save lanes › Checks tab shows "Line 1 lane rate" PASS / WARN with the carrier's agreed rate. A supplier never sees the lane fields or these checks.
8. **Foreign site Retry (pt 7)** – supplier 33807 (US): Master Data › the case › Retry: the log shows "Reloaded 1 corrected site(s)…" and then the site created; if Oracle rejects it again, the reason is shown (e.g. AP_INVALID_TCA_ERROR) with the unit name. Check with PK6 of the package script.
9. **Invoice mailbox (3.41)** – Masters › Settings › `mail_intake`: enabled true (second user approves). Send a mail with an invoice PDF to aptestho@dorfketal.com. Administration › Oracle connection › Invoice mailbox › **Read now**: the mail shows "To the Indexer queue"; Intake › Indexer queue has a new EM item (source e-mail, created by "E-mail intake"); in Outlook the mail is in the folder "Processed". A mail without attachment goes to "Not an invoice". Read now again: nothing is read twice.
10. **UAT allow-list (3.41)** – on the UAT server (relay open): Masters › Settings › `mail_allow_to` = ["your.name@dorfketal.com", …]. Mail to anyone else shows BLOCKED in the mail log and is not sent; an empty list sends nothing.

## v46j – Indexer screen like Submit invoice, e-mail files, work-owner fix, sign-in colour (Mitesh 03-Dec 01:38 "finalized"; Decision Log 3.44)
Install: unzip over D:\DKAP (keep deploy\.env), then `start-local.cmd` (or `start-local-oracle.cmd`). The image is rebuilt (two new mail packages from the npm registry); migration 050 runs by itself. No Oracle change: package v3.5, views v1.36a.
1. Sign-in page: #02B176 for the left half, then the gradient to dark green and grey.
2. Admin › Oracle connection › Oracle objects: views show **v1.36a – OK** (was "v1.36 – Older").
3. Masters › Work owners: open a Mundra NONPO row, add the 1st / 2nd owner logins only, Save. *Waiting for approval* shows only the logins changed – **Bills stays NONPO**. A second AP Finance user approves without an error. Try to change a Mundra row to Bills = All while the PO row exists: refused at once with the reason.
4. Intake › Indexer queue › add invoices: Came by shows **E-mail, Digital, Scanned**; no browser address list pops up over the fields. Under E-mail, add a mail saved from Outlook (.msg) or another mail program (.eml) with an invoice PDF attached: one item per attachment, From and Subject filled from the mail. Under Digital / Scanned an .eml / .msg is refused.
5. Open an item whose supplier GSTIN belongs to one portal supplier: **1. Supplier – Linked by GSTIN** at the top (Change unlinks it and it is not linked again by itself), then the same screen as Submit invoice: the PDF shows inside the page, header with labels **AI – Check / From E-Invoice QR / Typed**, the key above the form, lines, references, checks, CONFIRM ticks (a ticked field shows **✓ Checked**); Submit creates the bill as before. Reject / Skip are below.
6. An item with no portal supplier: Supplier card first (pick, or none), then the fields with the same labels, CONFIRM tick before **Confirm for AP & next**.
7. Backup / restore between PCs: `restore-local.cmd` alone now works (it clears schema mx as well).

## v47 – advances, GSTR-2B and GST hold (A1), reconciliation, Auditor, Stores contacts, viewer (Mitesh 03-Dec 19:12 "finalized - both together"; Decision Log 3.46–3.56, 3.58)
Install: unzip over D:\DKAP (keep deploy\.env), then `start-local-oracle.cmd`. Migration 051 runs by itself. Oracle team first: views **v1.37** and package **v3.6** (INSTALL.md v47 line). Admin › Oracle connection then shows package 3.6 and views v1.37 – OK.
1. Any bill with its invoice copy: **⇔ Wide view** gives the invoice about two thirds of the screen (Edge shows its tools as icons); the PDF opens fitted to the width; **⇤ Normal view** back. The choice is kept on every invoice page.
2. Click the version at the bottom right, or My account › About the portal: **pop-up** over the page; close it and the page (and anything typed) is as it was. My account › **Portal colours** (the top-bar button is gone).
3. Users: grant **AVP / VP Finance** and **AP Manager** (second Admin approves). Auditor: set Valid until first, then grant **Auditor** alone; sign in as the auditor: every page and Excel download, a yellow "view only" line, any change refused.
4. New advance: **Supplier's invoice expected by** is required. For a supplier with an advance past its date (paid before the portal: payment date + 120 days), the checks show "Earlier advance overdue" and the route ends with the AP Manager and the AVP / VP Finance (both approve under Approvals › My approvals).
5. A validated, unpaid bill of a supplier with open advances: My work › **Apply advances**; on the bill (Details) the card **Advances to apply** shows the advances with the suggested amount; **Apply … in Oracle** (package v3.6). Compare one application with a Workbench application on another invoice of the same supplier (package script AP1–AP4, incl. the TDS on the prepayment). Within 30 minutes the application shows **Confirmed in Oracle**. Or **Not now** with the reason.
6. Advances › **Advance ageing & closing**: buckets, overdue advances, **Close…** (refund / write-off / debit note) → the AP Manager approves on the same page / My work.
7. Users: grant **Tax team (GST)** to the Tax user. Invoices › **GSTR-2B match** › Upload: pick the DK GSTIN and month, attach the GSTR-2B Excel downloaded from the GST portal; results: In 2B / Amount differs / Not in 2B / ITC not available; tab **In 2B, no portal bill**.
8. A bill not in 2B whose Oracle due date is within 5 days: My work › **GST not in 2B: hold the GST?** for the AP user who sent it. In the Invoice Workbench split the GST into its own instalment and hold it, then **Done: GST split and held in Oracle** – within 30 minutes the card shows that Oracle has the held instalment. (Or **Not held** with the reason.) After a later 2B has it: **release** task.
9. A bill paid in full while not in 2B: e-mail to the AP user, the reporting manager (employee master) and the AP Manager; My work until the follow-up is recorded on the bill.
10. Administration › **Portal ↔ Oracle reconciliation**: per unit and day, and the exceptions (stuck, Oracle error, amount differs, Oracle invoice of source DK_AP_PORTAL without a portal bill). The AP Managers get the exceptions at 09:00.
11. Masters › **Stores contacts**: add Taloja with two owners; a GRN fix on a PO bill now goes to the 1st owner (2nd when the 1st is out of office). On a PO bill: **Flag to buyer** (GST rate / HSN / price) e-mails the PO buyer; My work until closed.
12. Supplier: Payments shows a **GST** column (held / released); My advances shows **Invoice due by**.

## v47a – advance application out of the portal (Mitesh 07-Dec 13:20 / 13:44 "finalized"; Decision Log 3.60)
Install: unzip over D:\DKAP (keep deploy\.env), then start-local-oracle.cmd. Oracle: views v1.37 only – package v3.6 is **not** to be created (Admin › Oracle connection asks for package 3.5 and views v1.37). v47 steps 1–4 and 6–12 stay; step 5 becomes:
5. A validated, unpaid bill of a supplier with open advances: My work › **Open advances: apply in Oracle** for the AP user who sent the bill. On the bill (Details) the card **Open advances of this supplier** lists them read-only with the suggested amount and order; there is no Apply button. Apply one in the Oracle Invoice Workbench (Actions › Apply / Unapply Prepayment): within 30 minutes the card shows it under **Applied in Oracle** and the My work item closes. Or press **Not needed** with the reason.

## v47b – old advances in one weekly mail; V56 hourly (Mitesh 07-Dec 14:29 "finalized"; Decision Log 3.64)

Views v1.37 are on EBS_TEST, so the portal now reads about 2,400 open prepayments, of which about 1,584 are more than 120 days old.

1. Oracle connection page (last status runs): after the first status run the detail shows `open_prepayments: <count>`. The runs within the next hour show `open_prepayments: not due (every 60 minutes)`; the first run after an hour reads V56 again.
2. Advances › Advance ageing & closing: the old advances appear in the buckets (most "Over 180 days"). The text under the page title says old advances are mailed once a week.
3. Test mailbox (/dev/mail): on any day there is **no** "Advance overdue …" or "Dorf Ketal advance …" mail for an advance paid before the portal – to AP or to any supplier.
4. On a Monday (or set Masters › Settings › advance_control › oldDigestWeekday to today's day: 0 Sunday … 6 Saturday, then wait for the next 10-minute run): each AP Manager gets one mail "Old advances past their date – <n> advance(s), ₹<total>", with totals per unit, the 25 largest suppliers and the CSV DK_old_advances_<date>.csv. It comes only once that day. Set oldDigestWeekday back to 1 afterwards.
5. Raise a portal advance with an expected invoice date of today + 7 days on a test supplier: the "invoice due" reminder still goes to the requester and the supplier as in v47.

## v47c – Retry of a site rejected in one unit and waiting in others (Mitesh 07-Dec 15:20 "finalized"; Decision Log 3.65)

Before: package v3.7 created on EBS_TEST (PKG37_VALIDATION.xlsx: PK10 two rows, I0 VALID, PK11 = 3.7 (07-Dec-2026)).

1. Administration › Oracle connection › Oracle objects for the portal: package 3.7, no warning.
2. Vendor › foreign test supplier 33807 (SP00000004), status Oracle error at WAIT_SITES (HOUSTON (Taloja) AP_DUP_PARTY_SITE_NAME): press **Retry WAIT_SITES** once.
3. The Oracle integration log shows "Reloaded 1 corrected site(s), corrected 3 waiting site(s) (4 on the address the supplier already has in another OU); SITES import request …", then one SITES import request per unit, then "Sites created: …" with HOUSTON for all five units, and the bank, registration and verify steps.
4. Run `Queries\DK_AP_v47c_Site_Reload_Check_v1.0.sql` (read-only) and save SITE_RELOAD_CHECK.xlsx: RC3 shows HOUSTON in all 5 units on party site 5512195 / location 160565.
5. If a unit is rejected again, do not press Retry a second time: save SITE_RELOAD_CHECK.xlsx and send it.

## v47d – foreign bank by SWIFT, contact through Oracle's API (Mitesh 07-Dec 16:11 "finalized"; Decision Log 3.66)

Before: package v3.8 created on EBS_TEST (PKG38_VALIDATION.xlsx: PK12 lists CREATE_VENDOR_CONTACT with the parameters and record fields named in the script, I0 VALID, PK13 = 3.8 (07-Dec-2026) and CREATE_CONTACT listed).

1. Administration › Oracle connection › Oracle objects for the portal: package 3.8, no warning.
2. Vendor › foreign test supplier 33807 (SP00000004), Oracle error at BANKS ("Parameter Country Code is required"): press **Retry BANKS** once.
3. The Oracle integration log shows a CONTACT_API line "Contact created on HOUSTON (contact …)" (or WARN with Oracle's own message – the supplier still goes on), then for each of the 5 HOUSTON sites "Bank account assigned to the site (assignment …)" and the payment method, then REGS and VERIFY ("Active: supplier 33807").
4. Run `Queries\DK_AP_v47d_Bank_Contact_Result_v1.0.sql` (read-only) and save BANK_CONTACT_RESULT.xlsx: BR1 one contact, BR2 one account on ICBKCNBJTZC / CN, BR3 five assignments.
5. If BANKS fails again, do not press Retry a second time: save BANK_CONTACT_RESULT.xlsx and send it with the log line.

## v47e – GSTR-2B consolidated report; invoice screen; Indexer Save (Mitesh 07-Dec 18:29 "finalized"; Decision Log 3.68)

GSTR-2B (Invoices › GSTR-2B match, as a Tax team user):
1. Upload › Dorf Ketal GSTIN: the list starts with "All Dorf Ketal GSTINs – consolidated report" and no longer shows the ISD GSTIN 27AAACD3819P3Z9 (Malad HO, GSTR-6A in v48). Pick All, the month field says "From the file".
2. Upload `Process Documents\GSTR-2B Consolidated Report upto Oct-26.xlsx`: the message reads about "8224 row(s) read – 8224 new, 0 updated, 0 unchanged, 0 amended", GSTINs 24AAACD3819P2ZG, 24AAACD3819P3ZF, 26AAACD3819P1ZD, 27AAACD3819P1ZB (and the other 2B GSTINs, as the report is the entity's), months 2026-04 to 2026-10.
3. Uploads tab: one row "Consolidated report" with those GSTINs, months and counts. Uploading the same file again is refused ("uploaded already").
4. In 2B, no portal bill: credit notes (e.g. WT052670022 of July) show as Credit note, separate from the invoice WT052670022 of May; "Type in 2B" shows R / SEWOP / C / D and B2B / B2BA / CDN.
5. Match results: a Wowtruck portal bill to Mundra SEZ without GST is "In 2B" when its number is in the file; it never gets a GST hold task.
6. Next month: save the report "upto Nov" and upload it with All – only the November documents count as new; a changed document counts as updated.

Invoice screen (supplier Submit invoice, or Indexer):
7. Type a quantity or rate: the line Taxable and GST and the totals change at once, even when the checks take longer.
8. A file read by both the PDF text and the AI (same invoice number / date), with the GSTINs of the master and amounts that add up: those fields show "✓ Verified" (no CONFIRM tick) and the check "Fields confirmed against the image" passes. Change the invoice number by hand: it needs the tick again.
9. A freight bill (Wowtruck): under Supporting documents the required documents (LR, proof of delivery, e-way bill) each have "Shown on the invoice itself"; tick LR and POD: the two FAILs turn PASS ("Shown on the invoice itself (ticked)"). After submitting, the bill's Documents show them as "Shown on the invoice itself (ticked by …)".

Indexer:
10. Open WT112650584, tick fields, press Save: "Saved on this queue item …". The queue shows it as "Saved – in progress" (by you) and the new tile "Saved – in progress" counts it; "To index" no longer does.
11. Open it again: the values and ticks are back. No new "Saved, not sent" copy is made (the two old copies from 07-Dec can be deleted from Submit invoice › Saved, not sent).

## v47f – GSTR-2B link by hand and column bands; Indexer list = invoice screen (Mitesh 07-Dec 19:50 "Finalized"; Decision Log 3.69)

GSTR-2B (Invoices › GSTR-2B match):
1. Match results: above the column names there are three coloured bands – Result, Portal bill, GSTR-2B. The 2B side has its own Number, Date, Type (Invoice · R · B2B), Taxable, GST and 2B month. Download to Excel: the headings read "Portal bill – Taxable", "GSTR-2B – Taxable" and so on.
2. As a Tax team user, on a bill "Not in 2B yet" or "Amount differs" press "Link to 2B…": the list shows 2B rows of the same Dorf Ketal GSTIN and supplier GSTIN that no bill has, closest amount and date first. Pick one, type the reason, Link. The result changes (e.g. "In 2B") and the note starts "Linked by hand by <you> – <reason>"; under the result it says "linked by hand".
3. Press Match again: the link stays.
4. In 2B, no portal bill: "Link to a bill…" on a row lists the portal bills of the same GSTINs not yet in 2B; linking works the same way. A 2B row already linked to one bill cannot be linked to a second ("unlink it there first").
5. Unlink (reason required): the bill is matched again by the portal on its own. As an AP user the Link / Unlink buttons are not shown.
6. Admin › Audit: GSTR2B_LINKED_BY_HAND and GSTR2B_UNLINKED with the reason.

Indexer:
7. After install, items still "To index" that were read before v47e show "Reading" for a minute or two, then come back (read once more).
8. The queue: "Fields to check" and the "N fields" pill now match the invoice screen – fields from the QR, "✓ Verified" (PDF text and AI agree, GSTINs of the master, amounts that add up and match the lines) and ticks saved on the item are not counted. Wowtruck items that showed 7 fields each should show far fewer, often 0.
9. A new item: the supplier shows as "Linked by GSTIN" in the queue as soon as the reading is done, before anyone opens it.
10. Open an item: fields show "✓ Verified" (hover for the reason) or "✓ Checked (saved)". "Read again" (bottom, next to Skip for now) sends the file for one more reading; the supplier link and the saved values stay.
11. GSTR-2B as second source: an item whose supplier's 2B (uploaded already) has the same invoice number, date and taxable value shows invoice number and date as "✓ Verified" – hover: "In GSTR-2B (supplier's filing)".


## v47g – e-mail intake, pre-load, GSTR-6A, reconciliation, submit bar (Mitesh 08-Dec 14:40 "finalized. also include GSTR-6A"; Decision Log 3.70 – 3.73)

Invoice screen:
1. Submit a bill with a failing check: the bar at the bottom stays in view and lists the failed checks as links; "Show all" lists them; pressing one scrolls to the field (it flashes red).
2. Indexer: open a queue item – the fields already ✓ Verified on the queue show ✓ Verified at once. Submit an item: no file error.

GSTR-2B / 6A (Invoices › GSTR-2B match):
3. Match results show Voucher no. and GL date, GST difference, Taxable difference (0.00 when matched) and Remarks; Link / Unlink are small buttons.
4. Press an invoice number: the bill opens read-only (also for a Tax team user).
5. Link: opens a full page with search and filters; Back returns to the results.
6. Upload Process Documents\Consolidated_GSTR_6A_042026050055.csv with "All Dorf Ketal GSTINs": the upload shows layout GSTR6A; ISD bills (27AAACD3819P3Z9) are matched against it.

Reconciliation:
7. Admin › Settings: set portal_go_live (e.g. 2026-12-01). "Oracle invoice, no portal bill" lists only Oracle invoices created from that date. Debit / credit memos no longer show an amount difference only because of the sign.
8. As AP Manager: "Mark as explained" on an exception, reason ≥ 5 characters; it moves to the Explained list; Undo brings it back. Admin › Audit: RECON_EXPLAINED.

E-mail intake (needs the Oracle supplier copy – mirror on):
9. Send an invoice by mail from a supplier in Oracle but not on the portal: the queue item shows the supplier as "Linked from Oracle" – no Master Data step.
10. A supplier whose PAN is in Oracle but not this GSTIN: AP Finance sees "Add GST site" in My work, pre-filled from the invoice; Start sends the site for approval. The Indexer cannot start it.
11. A supplier not in Oracle: AP Finance sees "Add supplier"; Start opens a supplier request (internal entry) with the invoice's details.
12. An invoice from SBI (20164) or another excluded payee: no task; the note says it is excluded from automatic linking.
13. An invoice with a Udyam number: the bill shows MSME and the 45-day date; an MSME master update task opens if the master is not MSME.

Pre-load and set-up:
14. Admin › Supplier pre-load: upload the RS7 output (column SUPPLIER_NUMBER). The plan shows load / excluded / not active / already. A second Admin approves: the reference records are made.
15. Admin › Approval set-up check: the list of gaps per unit ("Stops approvals" first).

## v47h – blank invoice screen fixed, Back to the list, Link column, Unsaved changes, sanction summary, user tabs (Mitesh 08-Dec 16:23 "finalized"; Decision Log 3.75 / 3.76)

1. Intake › Indexer queue: open a "Saved – in progress" item – the invoice screen shows (no blank page). Submit invoice opens the same screen.
2. GSTR-2B match › Match results: filter or scroll, press an invoice number, then "← GSTR-2B match": you are back on Match results with the same filters and scroll. Same from My work, Bills and My approvals.
3. GSTR-2B Match results as Tax team: Link / Unlink is the third column and stays in view while scrolling right. Same on "In 2B, no portal bill".
4. Purchase orders (or any list): type in the search, change a filter or the date range, then go to another page – no "Unsaved changes" pop-up. Start typing in a form (e.g. Submit invoice) and leave – the pop-up still comes.
5. Vendor › Sanction screening: the four tiles at the top – last re-screen (date and time), suppliers screened, new possible matches, next re-screen (Monday) with the last download. Under Lists, "Screening runs" lists past runs.
6. Administration › Users and roles: tabs "Dorf Ketal users (n)" and "Supplier users (n)"; Add user only on the first; the supplier tab shows supplier, number, request and its status.

## v47i – faster Submit, Pending with, Next for approval, Sending to Oracle card, TDS of the site (Mitesh 08-Dec 18:09 "finalized"; Decision Log 3.78 / 3.79)

1. Submit a bill with Dorf Ketal references (Indexer or Submit invoice): it is saved within about 30 seconds even when Oracle is slow; the button counts the seconds. If Oracle took longer, the checks show "still being checked" and, once Oracle answers, the real result (Admin › Audit: INVOICE_REFS_CHECKED_LATE). Server log: SUBMIT_TIMING with the time of each step.
2. Bills / AP review queue / My approvals: column "Pending with" (person, stage, since). Open a bill: "Pending with" under Status. As a supplier: no names, no routing, no agreement or TDS notes.
3. As an approver with two bills waiting: Approve the first – "Next for approval (1 left) →" opens the second; "Back to the list" returns.
4. Home (AP Finance): card "Sending to Oracle"; send a bill, the queued number and next batch time show; "Oracle errors" / "in Oracle today" open Bills filtered.
5. A Wowtruck bill (agreement not Active): the checks show "No Active agreement … the rate is not checked"; the agreement in draft is named.
6. Accounting & tax › TDS: "Oracle will deduct SEC. 194(C) at …% ≈ ₹…" with the lower-deduction certificate when there is one. Pick a site whose section does not fit the lines (e.g. a 194(J) site on a freight bill): a TDS check row appears, and Send asks for a reason (Admin › Audit: INVOICE_TDS_CONFIRMED). After validation, the applied rate is compared with the site's rate.
7. Refresh on a bill being sent: "Refreshing…", then "Updated hh:mm:ss"; a changed status flashes.
8. After installing: the "what changed" note lists v47i only; the version shows at the bottom of the left menu, not over the Submit bar.

## v48 – PO revision history; one Sites / Contacts import for all OUs (Mitesh 08-Dec 23:47 "finalized"; Decision Log 3.83 – 3.90)

Oracle first (EBS_TEST): **views v1.38** (`Queries\DK_AP_Portal_Oracle_Views_v1.38.sql`: PART v1.38 as APPS, then VA64 – VA67 as XXDK_PORTAL → V138_VALIDATION.xlsx) and **package v3.9** (`Queries\DK_AP_Portal_Supplier_Pkg_v3.9.sql`: PK14, PART 1, I0, PK15 → PKG39_VALIDATION.xlsx). Administration › Oracle connection then shows package 3.9 and views 1.38 as OK. Migration 056 runs by itself.

1. Purchase orders › open PO **11531085** (Taloja, 15 revisions) › tab **Revisions (15)**: revisions 14 down to 0, approved on / revised on, a one-line summary of the changes; the newest is opened (Where · What changed · revision before · this revision). Revision 0 = "Original PO – n lines". Compare two or three revisions with Oracle (PO Summary › Revisions / the archived PO), e.g. with VA65 / VA66.
2. Open the tab a second time: no wait (kept in the portal until the PO is approved again). Also try 11531694, 11531648, 11529516 (Taloja) and 12124827 (Dadra).
3. A PO under revision (REQUIRES REAPPROVAL): as AP the Revisions tab shows the amber box "Revision n – requires reapproval (Dorf Ketal only)" above the approved revisions; as the supplier (My POs & GRNs › Open PO › Revisions) only the approved revisions and the line "Invoices are checked against the latest approved revision (n)" – no amber box.
4. A PO copy printed by the portal shows as "PO copy rev n" on its revision; others "Not printed by the portal".
5. Before views v1.38 are run the tab says "Revision history needs Oracle views v1.38 (V57 – V59)"; nothing else on the PO page changes.
6. Supplier creation with sites in two or more OUs (or Retry / a new site for an existing supplier): the supplier's Oracle steps show ONE "SITES import request … (all OUs)" and ONE "CONTACTS import request … (all OUs)" instead of one per OU. READ-ONLY check: PK16 of the package script with the portal reference – every site row has the same IMPORT_REQUEST_ID.
7. Setting `oracle_all_ou_resp` (Masters › Settings, maker-checker): `{"enabled": true, "respKey": "DKCIPL_PAYABLES_MANAGER"}`. Switched off, or package older than 3.9, or the responsibility not assigned (Oracle answers ALL_OU_RESP_MISSING): the portal submits one request per OU as before. Invoice imports and validation always keep the per-OU responsibilities.


## v48e – AP Admin, Settings as forms, own role requests, PO fix routing, customs (Mitesh 15-Dec 14:42 "finalized everything with v48e"; Decision Log 4.28 – 4.35)
Database change: migration 061 runs by itself (role AP Admin; Stores contacts Team column; work_sla ROLE_GRANT daily, PO_COPY_FAILED added if missing; po_contacts.tax and po_match.oracleAlertDays removed). No Oracle change (package v3.9, views v1.39). No .env change.
Before you start: after the update nobody holds AP Admin, so settings and the AP Admin masters cannot be changed until two people have it.
1. My account › About the portal: v48e.
2. Users and roles › your own user › Change access: the note "Change to your own access – the other Admin approves it" shows. Tick Tax team (GST), Save. Waiting for approval shows it as **Self-request**; you cannot approve it; Amar approves it.
3. Ask for AP Admin for the two AP Admins (e.g. you and Amar, or two AP users). For a person who also holds AP Finance or Approver, the second Admin sees a red segregation-of-duties **warning** (not a block).
4. Make a mistake on purpose in Change access (e.g. untick every OU and tick a role): the error shows inside the form above Save, and the form stays open.
5. Masters › Settings: settings grouped by subject; each shows its explanation, owner (AP Admin / IT Admin) and value in words. As AP Admin 1, Change "PO bill matching": labelled fields with units; send for approval. AP Finance and the IT Admin cannot approve it; AP Admin 2 can. IT settings (e.g. AI reading) are changed and approved by the IT Admins only.
6. Masters › My work SLAs: one row per activity (days, level 1, level 2, daily reminder). Role grant request shows 1 day, Nobody / Nobody, daily reminder ticked.
7. Masters › Settings › Usual export ports per unit (AP Admin): fill 1801 INAJM6; 1193 INBHD6; 722, 102 and 1499 INNSA1 and INBOM4. A clearing bill of a unit linked to a shipping bill of another port shows a grey **Info** line on the Customs master card (no reason asked); a bill linked to a BOE shows no port line.
8. Masters › Stores and QC contacts: Team column (Stores / QC); add QC owners per unit and location (AP Admin, approved by the second AP Admin).
9. PO bill with a GST rate issue › Ask: the choices are Supplier corrects the bill, Stores corrects the receipt tax, buyer corrects the tax on the PO. With no Stores contact for the unit, the request goes to the AP review owner (Work owners) with "To redirect" in the subject.
10. Customs master: search Shipping bills for "Other companies", open one, ← Customs master: the search and filters are still there. Intake and backlog: type in Folder, then click another menu – no "Unsaved changes" message. **Read again all with check not OK**: the not-OK count drops as the files are read again (SB 2090303, 8953563, 8880520, 8948811 turn OK).
11. Supplier registration: Email 1 reads "the invited e-mail".

## v48d1 – quick fix: Indexer bill opens on its own page (Mitesh 14-Dec 21:23; Decision Log 4.26)
No database change, no Oracle change, no .env change. The customs-reader image is rebuilt.
1. My account › About the portal: v48d1.
2. Indexer queue › Bills created › click a row (as AP Finance): the bill opens on its own page (queue not visible above it); **← Indexer queue** returns to the queue with the same tile and filters.
3. Customs master › Shipping bills › SB 2090303 › **Read again**: containers 1 (CZZU3604393); the "containers read 0 <> SB 1" mark goes away; Documents line "check not OK" drops by one.
4. Close and open About the portal after Administration › Oracle connection › Check again: the views version shown is the new one without reloading the page.
5. (Optional) AI reading with `ANTHROPIC_BASE_URL=` empty in .env works too.

## v48d – feedback of 12-Dec and 14-Dec, e-mail house style, daily My work mail (Decision Log 4.18, 4.19, 4.21; build asked 14-Dec 18:23)
Migration 060 runs by itself. **Oracle: views v1.39** (`Queries\DK_AP_Portal_Oracle_Views_v1.39.sql`, one view, READ-ONLY) – until it is run, About the portal shows "needs v1.39" and the IFSC check finds only the 316 branches with a branch country.
1. My account › About the portal: v48d. The left menu has **no version line** at the bottom any more (4.18 point 2).
2. Masters › Department ↔ cost centre › Add: pick a department and **several cost centres** (each shows as a chip, × removes it); Send for approval. The second AP Finance user approves → one row per cost centre. Add again: the cost centres just added (and any in a request still waiting) are **not in the list**; typing one for another department is refused "Already linked …" (point 1).
3. Supplier registration, MSME step: open the Yes / No list near the bottom of the screen → it opens **upwards, over** the Back / Next bar (point 3).
4. After views v1.39: Bank step, IFSC **SBIN0000300** → "Bank branch found". The supplier never sees "Oracle" in a message: a wrong IFSC says "Bank branch not found for this IFSC – please check the IFSC; Dorf Ketal will verify it"; the Review step checks have no "IFSC in Oracle" row (point 4 / 4b).
5. New domestic invitation → the supplier's Contacts step shows **Email 1 = the invited e-mail, greyed** (point 5). For an existing Oracle supplier, Oracle's e-mail (if different) is in Email 2.
6. Customs master: open a BOE / shipping bill → the **PDF shows in the page** (points 6 / 8). Items table has **SWS** and **Total duty** (point 9). Search `2607005001` (no prefix) → the BOE of `IN95/2607005001` (point 10). A clearing bill quoting `2607005001` links to that BOE (8+ characters, no prefix).
7. Customs › Intake › Upload PDFs: pick 25 PDFs → "Uploading 1–10 of 25…", "11–20", "21–25", then one summary line (point 7).
8. Indexer queue: click **Being read**, **Bills created**, **Confirmed for AP** → the list shows those items, the tile is highlighted (no longer To index). As AP Finance, click a "Bill created" row → the bill opens (4.21 point 1).
9. Approver: open a non-PO bill with "No Active agreement" → **Checks to note before you decide** box at the top of Details with Warning / Failed lines and who acts (4.21 point 2).
10. Everywhere the Taloja unit shows (lists, filters, Users › OU access, Vendor invite, PO filter, e-mails): **Taloja / Mumbai**. Masters › Employees: Unit "Taloja / Mumbai" (old rows changed by migration 060). Locations (Taloja Plant, Malad HO) unchanged (4.21 point 3).
11. Supplier (Review step, before Submit): **Validate my details** card. Today it says "Online validation … is not connected yet" (KYC provider, cutover item 22). Once `kyc_provider.enabled`: 2 validations, each shows Matches / Does not match and what was found; then "Validation used – please submit" (4.21 point 4).
12. Supplier linked to an Oracle vendor with old invoices: Payments › invoices tab shows **no invoice dated before 01-Apr-2026** (open or not); a payment made after 01-Apr that settled an older invoice lists it on the payment / payment advice; payments before 01-Apr are not shown. My POs & GRNs: POs dated from 01-Apr-2026 only (setting `supplier_visible_from`) (4.21 points 5 / 6).
13. My work: no "Due today / Overdue" mail per item any more. At **10:00 IST** each person gets **one mail per activity** (e.g. "AP Portal – AP review: 2 overdue, 3 due today") with a table, Excel when more than 10 items (4.21 point 7; setting `work_digest`).
14. E-mails (test mailbox /dev/mail): every mail starts "Dear <name>," and ends "Regards / Dorf Ketal"; amounts "₹ 53,500.00"; dates "14-Dec-2026"; suppliers read "Supplier Portal", staff "AP Portal"; no ap.portal@dorfketal.com. Approval mails (E28 – E32) carry the table Sr. No. / Portal reference number / Invoice number / date / amount / supplier. Masters › Settings › `ap_unit_contacts`: fill each unit's AP e-mail – a rejection mail (E34) names that address (4.19).
15. E-mails changed one by one (4.19): E56 not sent to suppliers; E60 / E61 / E67 / E68 / E77 with an Excel file (xlsx); E70 also lists the ISD GSTIN's GSTR-6A; E72 once a day (19:00 IST, setting `gst_paid_digest`) with all bills paid that day; E73 also to the AP user and the AP review owner; E49 receipt tax goes to Stores; E44 an indexer's / AP user's saved invoice is never removed.

## v48c1 – quick fix: Oracle can no longer freeze the portal; screens read the copy (Mitesh 14-Dec 14:24; Decision Log 4.20)
No database change, no Oracle change. The image is rebuilt (16 workers, Oracle connect limit 10 s).
1. My account › About the portal: v48c1.
2. Indexer: submit the PO bill that hung on 14-Dec - it finishes (or stops with a message) within about 20 seconds.
3. Desktop with the office network / VPN cut while the portal runs (or ORACLE_CONNECT pointed at a wrong port in deploy\.env and the portal restarted): Purchase orders, AP review queue and other lists still show data; sign-out works; an Oracle step (e.g. Administration › Oracle connection › Check again) answers with "Oracle is not answering just now" within about 20 seconds.
4. Leave the copy behind for over an hour (as in 3): a yellow line at the top of every page shows "Oracle data on the portal is as of …". When Oracle answers again and the copy catches up, the line goes away by itself (within 5 minutes).
5. Desktop log: no more "po copies: … queued, 10 printed" lines every 15 minutes.

## v48c – portal e-mail through Microsoft Graph; replies and bounces kept out of the Indexer (Mitesh 12-Dec 12:18 "finalized"; Decision Log 4.16)
No Oracle change (package v3.9, views v1.38). Migration 059 runs by itself. Your PC keeps the test mailbox (`MAIL_LOG_ONLY=true`): nothing real is sent from the PC.
1. Administration › Oracle connection › Invoice mailbox: the line "Portal e-mail: test mailbox only (MAIL_LOG_ONLY=true)". On UAT: "sent through Microsoft Graph as aptestho@dorfketal.com, a copy kept in its Sent Items".
2. UAT server: `docker compose exec app node dist/src/mailCheck.js` → OK sign-in, OK Mail.Send present, OK sender mailbox reachable; with your address added → the test mail arrives, and its copy is in aptestho@'s Sent Items.
3. UAT: bootstrap (first users) → `mail_outbox` shows both set-password mails **SENT**; the links work.
4. UAT: sign in – the login code arrives from aptestho@dorfketal.com.
5. UAT: reply to one portal mail from your Outlook (e.g. "RE: Your AP Portal login code") with any PDF attached; get a bounce with `docker compose exec app node dist/src/mailCheck.js nobody.test.12345@dorfketal.com` (a made-up address – the "Undeliverable" answer comes back to aptestho@); Invoice mailbox › Read now → both moved to Outlook folder **Portal replies**, shown as `To "Portal replies" – Reply to a portal mail` / `– Bounce …`; nothing new in the Indexer queue.
6. UAT: a new mail with an invoice PDF (subject e.g. "Invoice 123") → Indexer queue as before (the "UAT intake test" mail of 12-Dec is the first one).
7. A PO copy larger than 3 MB mailed to a supplier contact on mail_allow_to arrives with the PDF (upload session).
8. Masters › Settings › mail_intake: `portalRepliesFolder` = "Portal replies"; set `secretExpires` to the secret's real expiry date.

## v48b – Customs master: BOE and shipping bills (Mitesh 11-Dec 20:55 / 20:58; Decision Log 4.11 / 4.12)
start-local.cmd builds and starts the new `customs-reader` service by itself (first time about 1 minute more).
1. Admin › Invoices › Customs master › **Intake and backlog**: Reader **Running**.
2. **Upload PDFs**: pick a few files from `EY_ITC_Reco\BOE_Inbox` and `Process Documents\EY_ITC_Reco_Handover\Shipping Bills` (up to 100). Within a minute they show under **Bills of entry** / **Shipping bills**; a file uploaded twice is counted under "already there".
3. **Bills of entry**: search `EGSU2147682` (a container of BOE 3037693) → the BOE; open it: IGM 1205925, master BL EGLV091600396112, 15 containers, IGST ₹64,61,743, the PDF on the right. Search `IN95/2607005001` (supplier invoice) → the same BOE.
4. Open BOE **8556345**: 21 licence / scrip debits (code RD), debit duty ₹462.40.
5. **Shipping bills**: SB 9045538 (LEO 44/189, FOB ₹57,80,915.45, drawback ₹69,371, RoDTEP ₹40,466); SB 9413016 shows **First copy only** until its LEO copy is uploaded, then **Final** (both files listed under Copies received).
6. Upload any other PDF (an invoice) → **Not readable** with the reason; Read again (Admin).
7. **Download Excel** on each list.
8. A clearing bill as a supplier with **Container no.** `EGSU2147682` on the line → as AP Finance open the bill: **Customs master** card with BOE 3037693 and checks A, B, D, E OK.
9. Same supplier, second bill, same SAC, BE no. 3037693 → check **D Stop**; **Send to Oracle** asks for the reason; with a reason it goes (Audit trail INVOICE_CUSTOMS_CONFIRMED).
10. A bill quoting BE no. `1234567` → check **A Warning**; upload that BOE later → the warning turns OK when the bill is opened again.
11. As the supplier, open the bill: no customs rows.
12. (With the Graph mailbox values in deploy\.env) send a test ICEGATE mail to the mailbox from noreply@icegate.gov.in – or let Mitesh's redirect rule do it on UAT: it does not reach the Indexer queue, it appears in the Customs master and the mail moves to `Customs processed`.

## v48a – sign-in, Users, masters, vendor onboarding, pre-loaded suppliers (Mitesh 09-Dec 23:07 "Finalized"; Decision Log 3.96 – 4.08)

No Oracle change (package v3.9, views v1.38). Migration 057 runs by itself. Full test list: `Claude outputs\DK_AP_Portal_R1_Test_Cases_v2.xlsx`.

1. Sign-in page: no "Accounts payable" label above "Dorf Ketal Supplier Portal".
2. As user A: type "work" in the menu search, open Masters › Work owners, filter a list (e.g. Users and roles › Name = limesh). Sign out; sign in as user B on the same browser: Home is shown and highlighted, menu groups closed, menu search empty, the list has no filter. Sign A in again: same clean start. Hidden columns and saved views stay for each user.
3. Users and roles: **View** on a Dorf Ketal user and on a supplier user – the Access form opens greyed (OU access, roles × OU), only Close. Also on an ENDED user.
4. Change access › untick a role › Save: the role shows "to remove – waiting"; Waiting for approval shows "To remove (waiting)"; the same Admin cannot approve; a second Admin approves (role ends) or "Keep the role". End user still ends at once.
5. Ask Approver for a user who has AP Finance in the same unit: the request shows a red "Warning – AP_FINANCE with APPROVER"; Approve all still works.
6. Masters › Department ↔ cost centre: add Finance & Accounts = the right cost centre (second AP Finance user approves). The page lists employees whose cost centre does not match. Employee master › change a Finance & Accounts employee: the Cost centre list shows only that department's; another one is refused.
7. Masters › Department HOD: with an All-OUs row for a cost centre, add a Dadra row with the same HOD – refused ("Already covered"); a different HOD is accepted.
8. Menu pinned open on a small screen: the version block at the bottom does not cover Settings.
9. Vendor › Invite supplier › New: the request shows "Invite awaiting approval"; no e-mail to the supplier until a second Finance user presses Approve invitation. Foreign supplier: unchanged (our team fills the form).
10. Vendor onboarding list: columns "With" and "Supplier no."; open a request: "Where it is now" (stage, who can act, since when); the header shows unit names (no "another unit").
11. Submitted request: "↩ Return for changes" (back to the supplier) and "✕ Reject" (final, asks to confirm; supplier mailed, login closed).
12. Invite › Existing Oracle supplier that is already on the portal (e.g. 33805): the e-mail shows read-only (its portal login). The new-unit request shows "What this invitation asks for" (new units, sites per GSTIN and TDS, bank) before Approve invitation.
13. Foreign supplier form › Bank: "Bank letter (the bank's confirmation of the account)"; after uploading it the check turns PASS at once.
14. Supplier › Registration › Change bank account: type an IFSC – bank and branch names show.
15. Sign in as CFO › Sanction screening: only Possible matches (no tiles, no lists). AP Finance sees the full page.
16. Tax team › GSTR-2B match › Upload GSTR-2B / GSTR-6A: the list has "27AAACD3819P3Z9 · … (ISD) – GSTR-6A"; picked, the file must be the .csv and the month is read from the rows. "All" with a .csv is refused.
17. Create a supplier (Master Data): the VERIFY step ends without waiting for the 15-minute copy.
18. Administration › Supplier pre-load › tab **Pre-loaded suppliers**: every pre-loaded supplier with units, active sites, PAN / GSTIN masked, Oracle status, Last transaction, portal status, pre-load ref; "as of" time (refreshed every hour).
19. MSME 45-day tracking between 00:00 and 05:30 IST: days left are the same as after 05:30.
20. restore-local.cmd with a wrong file name: "was not found – nothing was changed"; with `backup\dkap_local_….sql` from the AP Automation folder: it is found.


## v48f (23-Dec) – finalized tracker items and bank reconciliation
Start with `start-local.cmd` (or `start-local-oracle.cmd` for the Oracle steps). Migration 062 runs by itself.
1. **Advance, 2nd approval (row 5):** a non-PO advance → after the approver the AP Manager of the unit gets it in My work (ADVANCE_APM).
2. **PO advance limit (rows 6 / 13):** a PO with terms "50% advance…" → an advance above 50 % of basic value is refused; MSME with 100 % advance terms passes the check.
3. **Several addresses per GSTIN (row 7):** supplier registration › "+ Add another address for the same GSTIN".
4. **Blocked supplier (row 8):** a supplier on hold in Oracle (or a sanction true match) → Approve / Send / Submit shows the pop-up and stops.
5. **One-time vendor (row 9):** Indexer › an item › "One-time vendor" → fill payee, bank, IFSC, approver mail → Preview shows the checks → Submit makes a bill on supplier 10649 for the AP Manager.
6. **Supplier without portal access (row 10):** Suppliers › Invite › "Fill for the supplier".
7. **PO page (rows 12, 22, 35):** terms description, payment columns on the Invoices tab, DBK card (needs views v1.40).
8. **Small fixes (rows 16 – 21, 23, 24, 29):** menu chevron, digest wording, My work PO link, Print only when Approved, Invite Cancel, Masters View, Users unit / dept / location, supplier sees "Submitting…".
9. **Help (row 26):** menu Help › manual for your role.
10. **Invoice reading (rows 28, 32 – 34):** LR / POD inside the invoice file is found; one load per bill; a bill with two TDS sections is split into -A / -B on Send; a container number billed twice shows a warning.
11. **TDS card (rows 30 / 31):** the section and rate come from Oracle's set-up; a lower certificate shows its rate (views v1.40).
12. **DBK to EXIM (row 36):** an advance on a PO with DBK claimed by DK goes to the EXIM Team.
13. **Agreement expiry (row 37):** set an agreement to expire in 25 days → a My work item and a mail next minute.
14. **Ageing (row 39):** Reports › Current ageing; Excel download.
15. **Bank reconciliation (row 27):** Masters › Settings › brs › enabled on (local only). Bank reconciliation › Statements › Upload a *synthetic* MT940 / BAI2 file (never a real bank file on the PC) → lines, rules, queue; Monthly BRS › Prepare / Review by two users. Without Oracle the Oracle steps wait with "Oracle not connected".


## v48g (25-Dec) – AR receipt automation (tracker rows 40 – 54) and bank guarantees (rows 14 / 15)
Start with `start-local.cmd` (or `start-local-oracle.cmd` for the Oracle steps, after package v4.1 / views v1.41 are on EBS_TEST). Migrations 062 and 063 run by themselves. Give your test users the roles AR team, AR approver, AR Head, Sales HOD, Supply Chain (two different people for preparer and approver). Never a real bank file or a real advice with customer bank details on the PC: use synthetic files.
1. **Masters (G12):** Masters › AR receipt methods / AR deduction activities / AR approval limits / AR miscellaneous receipt rules / AR UTR rules per bank / AR sales persons – a change by the AR approver waits for the AR Head (Administration › Waiting for approval) and the other way round.
2. **UTR rules (G1):** AR receipts › Daily control › switch on the Kotak account (AR Head, evidence text). Bank reconciliation › Upload a synthetic MT940 with a customer credit whose text holds a UTR → the line shows item type T22 and "Number written" = the UTR (rule G1). Switched off: the bank's own number as in v48f.
3. **Switch on AR (local only):** Masters › Settings › ar_receipts › enabled true. Within a minute the credit appears in AR receipts › Customer receipts as "Customer to confirm" with a suggested customer (G2 / G3).
4. **Confirm the customer:** Confirm on a suggestion or search by name. Status "To prepare". A second credit with the same payer text later shows this customer first (learned).
5. **Advice (G4 / G5):** Upload a synthetic CSV / Excel advice (columns Invoice No, Invoice Amount, TDS, GST TDS, KPI, Net Paid) → invoices and deductions filled; numbers not in Oracle are named; "Applied … – ties" when the advice adds up to the credit.
6. **Send for approval / KPI owner / approve (G6):** Send → the KPI line waits for the Sales HOD (AR receipts › Deductions to approve); the preparer cannot approve; the approver above her limit gets "the AR Head approves"; the AR Head approves.
7. **Posting (G7, Oracle):** within a minute the item shows "In Oracle" with the receipt id; Steps show the Oracle message; PK21 (package file) shows the receipt, applications and adjustments with the KPI account 12.624320.<product>.<client>.101.…; after AutoReconciliation the item is "Reconciled".
8. **Refusal:** make Oracle refuse (e.g. an invoice already closed) → "Oracle refused" with the message, nothing kept in Oracle; Return → correct → approve again. "Post again" only for a temporary refusal.
9. **Closed period:** a GL date in a closed period is refused at Send; an item held after approval gets a new GL date from the approver.
10. **Advance (G8):** Kind "Customer advance (On Account)" → posted On Account; AR receipts › Advances on account › pick the receipt → apply to an invoice → the approver approves → applied, the bank line stays reconciled.
11. **FC (G9):** an INR account credit for a USD invoice → invoice currency USD, net USD amount → the bank rate is shown; an FC account credit → receipt in the account currency (rate type 1001).
12. **Several units (G10):** pick invoices of two units on one credit → two receipts with the same number, then the line is reconciled to both (Steps: CLEAR_MULTI).
13. **Water Division / misc / not a receipt:** Kind Water Division → misc receipt in Taloja; "Not a customer receipt" sends the credit back to the BRS work queue (T19).
14. **Register, control, My work (G11):** AR receipts › Deduction register (Excel), Daily control ties; My work shows Customer receipt to prepare / approve / deduction to approve.
15. **Realisation and statements (G14 / G15):** AR receipts › Export realisation lists FC invoices 9 months after the BL date; Outstanding statements › Make a draft → remarks → Send (the mail goes to the sales person; locally only to the mail log).
16. **Bank guarantees (rows 14 / 15):** Invoices › Bank guarantees › Record a PBG on a PO (the supplier comes from the PO; an expiry before the received date warns); PO guarantees › requirement (PBG 10 % suggested, ABG yes / no); with `bg_control.abgForAdvanceFrom` set, an advance on a PO without a received ABG stops at the checks; Extension makes a new record; Return → AP Manager approves (needs `letterNext`) → letter DKCL/RTN/BGnnn opens for print → enter courier and POD → Returned; an ABG return before expiry is refused; Excel upload → a second AP user approves; with `holdFrom` set, a PO bill in Oracle of a PO whose PBG is missing shows in Holds to apply.


## v48l (31-Dec) – BRS-only roles, set-up review fixes, sales persons by rule, grouped menus

1. Menu › Masters shows 7 groups (Organisation & People, AP Bills & Approvals, Tax & Compliance, AR Receipts, Bank Reconciliation, Employee Expenses, Settings); Administration 3 (Users & Access, Oracle, Services & Tools). A group opens a page of tiles; a tile opens the page with "← Masters › <group>". Menu search "mileage" finds Expense Mileage Rates.
2. Titles in Title Case (Employee Master, AR Receipt Methods, Department ↔ Cost Centre …).
3. Users and Roles: give a BRS Preparer the BRS Reviewer role → refused ("cannot be held by one person").
4. AP Finance user: BRS pages open, no Upload / Decide / Prepare buttons. BRS Preparer: upload, queue decisions, charge rules, Prepare. BRS Reviewer: Review and sign / Return; a reviewer cannot prepare.
5. BRS Owners: the pick list shows BRS Preparer, BRS Reviewer and EXIM Team users only.
6. Masters › Bank Reconciliation › BRS Activities: per unit activities, no receipt method section; Settings no longer lists BRS activities.
7. Bank Accounts (BRS) › Add account: no Phase; fields on one grid (From Oracle / Portal settings).
8. Any master: View shows the same form as Add / Change (read-only) with Change and ← Back. AR Receipt Methods › Change shows the bank account and unit (grey) and the method list.
9. AR Deduction Activities: GL account shown next to the Oracle activity (column and form, view only).
10. AR Sales Persons: Add with an employee (e-mail from the master); a person not in the master with a Dorf Ketal e-mail; a non-Dorf Ketal e-mail is refused.
11. AR Sales Person Rules › Upload rules (Excel) with the first-load file; the uploader cannot approve; a second AR approver / AR Head approves → rules active, sales persons added. AR receipts › Invoice Sales Persons: By rule / Rules disagree / No rule; confirm one with a reason; the statement of that person then holds it; intercompany / FPS / scrap invoices get no statement.
12. Indexer bill page: Cancel with nothing changed goes straight back to the queue; with a change it asks "Leave without saving what you changed?". PO advance whose PO terms have no % but whose Note to Vendor says "30% advance": the check shows 30 % "from the PO's Note to Vendor – AP to confirm".

## v48k (30-Dec) – review of v48f – v48j1 (no pop-ups, Oracle lists, employee master linkage)
1. **No pop-ups:** every Reject / Return / Reverse / Not a receipt / Credit returned / GL date / switch-on asks for the reason in a box on the page under the button (Confirm / Cancel); Remove role, Discard draft, Delete saved, Read again, Full load ask "Sure? Yes / No" on the page. No browser box anywhere.
2. **Forms in the page:** BRS work-queue decision, Charge rule, Bank account, BRS owners, Masters › View, My work Reassign / MSME done, Close advance – each opens as its own page with ← Back.
3. **Lists, not drop-downs:** every pick on the BRS, AR, Expenses, Settings and Masters pages is a type-ahead list.
4. **Bank accounts (BRS) › Add account:** pick the Oracle bank account → bank, branch, number, currency filled (read-only); the unit list shows only the account's Oracle units.
5. **AR receipt methods:** rows from Oracle; Change offers only Oracle's methods of that account and unit.
6. **AR deduction activities / misc rules:** the activity is picked from Oracle (Adjustment / Miscellaneous cash of the unit); name and GL account are filled; no id or CCID typed.
7. **AR sales persons:** pick from Oracle's salespersons; e-mail comes from the employee master (a salesperson without an employee in Oracle is refused with the reason).
8. **AR approval limits:** read-only page from Oracle; a receipt above Anita's limit goes to the AR Head.
9. **Settings › BRS activities (Oracle) / Advance % of PO payment terms:** per unit activity pickers and receipt methods per account; terms picked from Oracle's list.
10. **Employee master:** Grade is a list showing its policy level. **Expense types:** natural account from the GL list. **Class A cities:** Oracle city list. **GST input accounts:** account picker.
11. **Expenses:** claim line City from the city list ("Outside India" to type); Our GSTIN from the Dorf Ketal GSTINs; travel request cities from the list; Send back / Reject need a reason; Remove line asks first.
12. **Users › Add user:** pick the employee → user ID (e-mail) and mobile filled from the employee master; "Test login" lets you type …test@dorfketal.com.
13. **Sign-in batch:** Expenses › Employee file and sign-ins › Batches › open the batch → list of employees with "On approval" (new login / role added / skipped and why) → Approve, or Reject with the reason on the page.
14. **Look:** top bar shows your name only (roles in My account › My roles); AR receipts and Expenses have menu icons; the group arrows sit in the middle; upload buttons have the normal size.

## v48j (29-Dec) – UAT test mailbox
1. Setting mail_test_mailbox off: a mail to someone not on mail_allow_to is BLOCKED in the mail log, no menu item.
2. Switch it on (second Admin approves): Administration › Test mailbox (UAT) appears for Admins only; AP Finance cannot open /api/test-mailbox.
3. Ask a sign-in batch for a test employee → the set-password mail shows in the Test mailbox with its link (not sent); open it in a private window and set the password; the login code at sign-in shows there too.
4. A mail to Mitesh / Amar (on mail_allow_to) still arrives in the real inbox.
5. Switch it off → the menu item goes; within an hour the kept codes / links read "[content removed – UAT test mailbox]".

## v48i (29-Dec) – OFFICE site for expense claims

1. About shows v48i (migration 064, package 4.2, views 1.45).
2. Employee with HOME and OFFICE sites in the unit: the audited claim goes to Oracle on the OFFICE site (Oracle log on the claim shows the site; AP invoice Workbench shows site OFFICE).
3. Employee with only a HOME site: the claim stops with "No OFFICE site – … has only pay site(s) HOME …" and a My work item for Master Data; after the OFFICE site is added in Oracle and the copy refreshes, Retry loads it.
4. Employee advance: the PREPAYMENT goes to the OFFICE site too.

## v48h (28-Dec) – AR receipts from bank credit alerts (row 55) and employee expenses stages 1 – 4 (row 56)
Start with `start-local.cmd` (or `start-local-oracle.cmd` for the Oracle steps, after package v4.2 / views v1.45 are on EBS_TEST). Migration 064 runs by itself. Use synthetic data only: no real alert, employee e-mail or mobile in a test file.
**Bank credit alerts (row 55)** – with `ar_receipts.enabled` true (v48g step 3).
1. AR receipts › Bank credit alerts › Upload saved alert: a .txt starting `From: bankalerts@kotak.bank.in` with the Kotak text ("Rs. … has been credited to your Kotak Bank a/c XX4945 on … via NEFT transaction from … Your Unique Transaction Reference Number (UTR) is: …") → "Receipt item made"; the same alert again → "Same UTR already taken"; another sender → "Not a bank sender".
2. Open the receipt item (Customer receipts, From = alert): the alert card shows bank, account, UTR, payer, mode; a suggested customer. Send for approval is refused until **Confirm the credit** (where you saw it) is done – who and when are shown.
3. Prepare and approve as in v48g steps 4 – 7 (approver ≠ preparer); posted with receipt number = UTR.
4. Upload a synthetic MT940 for the same account with the credit (same UTR and amount) → no second item; the alert item shows "statement line found"; after posting, AutoReconciliation closes the line.
5. An alert without its statement line: after 2 working days My work shows "Credit alert: no statement line yet". **Credit not received / returned** → not posted: Cancelled; posted: "Credit returned – reverse" for the approver → Reverse closes it.
6. An ICICI alert whose XX digits fit two accounts → "Pick the account" on the alerts page.
**Expenses** – Masters › Settings › expenses.enabled true (local only).
7. **Masters:** Masters › Expense grade map / limits / class A cities / mileage rates / types / special approvers / GST input accounts – a change waits for a second Expense masters user.
8. **Employee file:** Expenses › Employee file and sign-ins › upload a synthetic file in the HR layout (header row 2: EMPLOYEE CODE … Email ID, EmpStatus, MobileNo, Grade_Code) → report (e-mail, mobile, manager, grade lists; Report Excel); the uploader cannot approve; a second user approves → Employee master shows grade, mobile, HR status; leavers ended.
9. **Sign-ins:** an Admin picks employees and asks; a second Admin approves → set-password mail (mail log); L0 is never offered; no e-mail = blocked.
10. **My expenses:** sign in as the employee → grade, level, travel mode and limits shown. Upload a bill photo / PDF (AI reading on: several bills in one file are split; off: type the fields) → Add as a line → the line goes into the monthly claim of its date.
11. **Policy:** a Mumbai hotel above the level's night limit → HOD exception with the limit; Personal items → STOP; business meal with one name → STOP; mileage amount ≠ km × rate → STOP; a mobile handset in the monthly claim → own claim needed; trip allowance with a hotel the same day → STOP.
12. **Submit and approve:** Submit → route reporting manager → HOD (only with an exception) → AP Finance; the employee cannot approve; Recall works until the first approval; the HOD can tick "Exception not approved" → paid up to the limit; AP Finance audits (not someone who approved earlier).
13. **Oracle (Oracle connection):** after the audit the claim goes to Oracle as EXPENSE REPORT on the employee supplier (status In Oracle, invoice number = claim reference); `DK_AP_Expense_Load_Test_v1.0.sql` L1 – L4. An employee without an employee supplier → Oracle refused + My work for Master Data; Retry after the fix.
14. **Next month:** add a bill of a month already submitted → it goes into the next month's claim.
15. **Mobile / goods shifting:** Mobile handset claim → approvers from Masters › Expense special approvers, then AP Finance; above ₹10,000 or within 4 years → stop.
16. **Travel:** Expenses › Travel requests › New → the manager (international: HOD with budget) approves → Travel Desk books with cost → a hotel the employee also claims for those dates needs the HOD; international: Open the trip claim.
17. **Advance:** Expenses › Advances → HOD approves → AP Finance sends to Oracle (PREPAYMENT on the 436201 account of `expense_advance_account`); a second advance while one is open is refused; the claim later shows the advance AP applies in the Workbench.
18. **GST credit:** a hotel bill with our GSTIN; GSTR-2B upload with the bill → Expenses › GST credit › Match → matched; AP Finance prepares the month's list; the Tax team approves (not the preparer); Send journals → one journal per unit (G1 in the load-test file); Excel for GSTR-3B.
