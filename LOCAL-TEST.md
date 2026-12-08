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
