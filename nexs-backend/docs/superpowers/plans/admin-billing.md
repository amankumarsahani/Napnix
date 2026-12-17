# Napnix billing module Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Customers, recurring charges, FY-numbered invoices, receipts that post Finance deposits, reports, and CA exports in the Napnix admin.

**Architecture:** New `services/billing/*` modules in nexs-backend own all money logic. Each module is a set of plain functions that take `db` (a mysql2 pool or connection) first, so tests can pass a real test DB or a fake. One controller exposes them under `/api/billing`. A daily worker creates drafts and sends reminders. Nexspire-admin gets a Billing nav group, pages under `src/pages/billing/`, a shared `CustomerSelect`, and a rewritten tenant Billing tab.

**Tech Stack:** Node 24, Express, mysql2 (MariaDB), `node --test`; React 19, React Query v5, Tailwind 4, Vitest.

**Spec:** `docs/superpowers/specs/admin-billing.md` (requirements: `docs/requirements/admin-billing.md`). Read both before any task.

## Global Constraints
- Repos and branches: backend `NexSpireSolutions` (main branch `master`), branch `anu/feat/admin-billing`. Admin: `Nexspire-admin`, branch `anu/feat/admin-billing`. No worktrees.
- Commits: `anu: <what>`, with no Co-Authored-By line.
- "Today" and every date decision use IST: `require('../../utils/businessClock').today()` returns `'YYYY-MM-DD'`. Never use `new Date()` for a business date. Treat dates as `'YYYY-MM-DD'` strings end to end.
- Money is DECIMAL(12,2). mysql2 returns DECIMAL as strings, so pass every DB amount through `round2(Number(x))` before arithmetic.
- Invoice numbers: `NPX/26-27/0001`. Credit notes: `NPX-CN/26-27/0001`. The prefix comes from setting `billing_invoice_prefix`. The FY runs 1 Apr–31 Mar.
- No GSTIN saved → title "Invoice", every tax field 0. GSTIN saved → "Tax Invoice". Same state code → CGST+SGST (half each); different → IGST. Rates are GST-exclusive, default 18.
- Invoice payments never call `activateTenantAccess`. Drafts are never issued or sent automatically.
- All `/api/billing/*` routes sit behind the existing `auth` + `isAdmin`.
- SQL migrations are split on `;` by `database/migrate.js`, so no `;` may appear inside a string literal in a `.sql` migration.
- Tests never call Razorpay, SMTP or prod. DB tests run only when `BILLING_TEST_DB` is set (a local throwaway DB) and are skipped otherwise.
- Expense categories that need a customer: `Client Payment`, `Subscription Revenue`, `Sales`. Capital categories: `Capital In`, `Capital Out`.

## Review Focus
1. DECIMAL strings from mysql2: `'1000.00' + '500.00'` concatenates. Every total, balance and credit must be numeric. Pinned in Task 6 (`receipt totals are numbers`).
2. Server in America/New_York: an invoice dated `'2027-04-01'` must land in FY 27-28 even when `TZ=America/New_York`, because a date string must never pass through `new Date()` local parsing. Pinned in Task 2 (`fyOf ignores process TZ`).
3. Amounts typed like `"1,000"`, `"₹500"`, `""` or `"abc"` must get a 400 with `field`, not be stored as 0 or NaN. Pinned in Task 12 (`rejects non-numeric amounts`).
4. Sending to a customer with no email: send returns `send_error: 'Customer has no email'` and the invoice stays issued, with no crash. Pinned in Task 8.
5. Voiding a receipt that paid an invoice: the invoice returns to issued or partially paid, and the linked deposit and fee expense are soft-deleted. Pinned in Task 6 (`void receipt reverses invoice and finance`).

---

## Backend (nexs-backend)

### Task 1: Test DB harness and core migration

**Files:**
- Create: `database/migrations/075_billing_core.sql`
- Create: `tests/billing/helpers/db.js`
- Test: `tests/billing/schema.test.js`

**Interfaces:**
- Produces: `const { skip, getDb, resetBilling } = require('./helpers/db')`.
  - `skip`: string reason, or `false`.
  - `getDb()`: a mysql2 promise pool on `BILLING_TEST_DB`.
  - `resetBilling(db)`: truncates the billing tables, `expenses`, `clients`, `tenants`, `settings` billing rows and `billing_series`, then inserts one plan and the seed settings.
  - Tables and columns exactly as in the spec's Data section, including `recurring_charges.timing` and `UNIQUE(source_type, source_id, type)` on `expenses`.

- [ ] **Step 1: Write `tests/billing/helpers/db.js`**. When `BILLING_TEST_DB` is unset, `skip = 'BILLING_TEST_DB not set'`. Otherwise, on first `getDb()`: `DROP DATABASE IF EXISTS`, `CREATE DATABASE`, then run `node database/migrate.js` with `DB_NAME=<BILLING_TEST_DB>` via `child_process.execFileSync`. Refuse to run when the name does not end in `_test`.
- [ ] **Step 2: Write the failing test** `schema.test.js` → `test('billing tables exist', { skip }, ...)`. It asserts that `SHOW TABLES` includes `recurring_charges, billing_series, invoices, invoice_items, credit_notes, receipts, receipt_allocations`, that `clients` has `tenant_id, billing_name, billing_address, state, state_code, gstin`, and that `expenses.type` accepts `'capital'`.
- [ ] **Step 3: Run** `BILLING_TEST_DB=nexspire_billing_test npm test -- tests/billing/schema.test.js`. Expected: FAIL (tables missing). If migrations 001–074 fail on a fresh DB, stop and report: the harness then needs `database/schema.sql` first.
- [ ] **Step 4: Write `075_billing_core.sql`** per the spec Data section. Seed the `settings` rows with `INSERT IGNORE … category 'billing'`. Use `ADD COLUMN IF NOT EXISTS` / `CREATE TABLE IF NOT EXISTS`.
- [ ] **Step 5: Run** the same command. Expected: PASS. Run `npm test` without the env var. Expected: billing tests skipped, the rest pass.
- [ ] **Step 6: Commit** `anu: billing schema (075) and test DB harness`.

### Task 2: Pure money helpers

**Files:**
- Create: `services/billing/money.js`
- Test: `tests/billing/money.test.js`

**Interfaces:**
- Produces, from `money.js`:
  - `round2(n:number|string):number`
  - `parseAmount(v:any):number|null`: null for `''`, `'1,000'`, `'₹5'`, NaN, ≤0
  - `fyOf(date:'YYYY-MM-DD'):'26-27'`
  - `fyRange(fy:'26-27'):{from:'2026-04-01', to:'2027-03-31'}`
  - `formatNumber(prefix, kind:'invoice'|'credit_note', fy, n):string`
  - `computeTotals(lines:[{quantity, rate, taxRate}], ctx:{gstin, sellerStateCode, buyerStateCode}):{lines:[{amount,cgst,sgst,igst}], subtotal, cgst, sgst, igst, total, isTaxInvoice}`
  - `invoiceStatus({status, total, paid, credited}):status`: keeps `draft`/`void`
  - `ageBucket(dueDate, today):'current'|'0-30'|'31-60'|'61-90'|'90+'`
  - `addCycle(date, cycle, anchorDay):date`
  - `periodFor(date, cycle, timing):{start, end}`

- [ ] **Step 1: Write the failing tests**:
  - `fyOf('2027-03-31')==='26-27'`, `fyOf('2027-04-01')==='27-28'`
  - `fyOf ignores process TZ`: set `process.env.TZ='America/New_York'`, then `fyOf('2027-04-01')==='27-28'`
  - `formatNumber('NPX','invoice','26-27',1)==='NPX/26-27/0001'`, `formatNumber('NPX','credit_note','26-27',12)==='NPX-CN/26-27/0012'`
  - `computeTotals` with no gstin: all tax 0, `isTaxInvoice=false`. Same state, 1000 @18: cgst 90, sgst 90, total 1180. Other state: igst 180. Line 333.33 ×3 rounds per line to 999.99.
  - `invoiceStatus`: total 3000/paid 1000 → `partially_paid`; paid 2500 + credited 500 → `paid`; draft stays draft
  - `ageBucket`: due = today → `current`; overdue 1, 30, 31, 60, 61, 90, 91 days → `0-30`, `0-30`, `31-60`, `31-60`, `61-90`, `61-90`, `90+`
  - `addCycle('2027-01-31','monthly',31)==='2027-02-28'`, then `addCycle('2027-02-28','monthly',31)==='2027-03-31'`
  - `periodFor('2027-02-01','monthly','advance')` → `{start:'2027-02-01', end:'2027-02-28'}`; with `'arrears'` → `{start:'2027-01-01', end:'2027-01-31'}`
  - `parseAmount('1,000')===null`, `parseAmount('999.995')===1000`, `parseAmount(0)===null`
- [ ] **Step 2: Run** `npm test -- tests/billing/money.test.js`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `money.js`.** Date maths works on `Date.UTC` parts parsed from the string, never local `new Date(str)`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `anu: billing money helpers`.

### Task 3: Number series

**Files:**
- Create: `services/billing/db.js`, `services/billing/numbering.js`
- Test: `tests/billing/numbering.test.js`

**Interfaces:**
- Produces: `withTx(pool, fn(conn)):Promise<any>` (begin/commit/rollback/release). `nextNumber(conn, kind, date, prefix):Promise<string>`. `class BillingError extends Error { status, field }` in `db.js`.

- [ ] **Step 1: Failing DB tests** (`{ skip }`):
  - two `nextNumber` calls in FY 26-27 → `NPX/26-27/0001`, `NPX/26-27/0002`
  - a date of 2027-04-01 → `NPX/27-28/0001`
  - credit notes use their own counter
  - 10 parallel `withTx(pool, c => nextNumber(c,'invoice','2026-12-17','NPX'))` → 10 distinct values, `0001`–`0010`
- [ ] **Step 2: Run** with `BILLING_TEST_DB`. Expected: FAIL.
- [ ] **Step 3: Implement.** `INSERT IGNORE INTO billing_series (kind, fy, next_no) VALUES (?,?,1)`, then `SELECT next_no … FOR UPDATE`, `UPDATE next_no = next_no + 1`, then `formatNumber`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `anu: billing FY number series`.

### Task 4: Customers, backfill, provisioner hook, client fields

**Files:**
- Create: `services/billing/customers.js`, `database/migrations/076_billing_backfill.js`
- Modify: `services/provisioner.js` (after the tenant row insert, next to step 10.1's non-fatal pattern), `controllers/client.controller.js` (create/update accept and return the billing fields; add `statement`), `routes/client.routes.js` (`GET /:id/statement`)
- Test: `tests/billing/customers.test.js`

**Interfaces:**
- Produces:
  - `ensureForTenant(db, tenant):Promise<clientId>`
  - `suggestForText(text, clients:[{id,name,company,billing_name}]):[{client_id,name,score}]`, sorted by score desc, max 3, score 0–1
  - `creditOf(db, clientId):Promise<number>`: non-legacy, non-voided receipts minus allocations
  - `statement(db, clientId):{client, invoices, credit_notes, receipts, credit}`
- 076 runs the spec's backfill steps 1–4 exactly (step 4 updates the two Verma `payments` rows by invoice number).

- [ ] **Step 1: Failing tests**:
  - `ensureForTenant` twice → one client row with `tenant_id`
  - `suggestForText('Verma Advertisement', [Verma Advertising, Verma Industries, Devbhoomi])[0].name==='Verma Advertising'`
  - `suggestForText('devbhoomiarchitects', …)[0].name` is Devbhoomi (pure test, no DB)
  - DB: running 076 on 3 tenants (2 active) → 3 clients, 2 charges with `active=0, timing='advance', next_invoice_date`= the 1st of next month IST
  - a `Grant / Investment` deposit becomes `type='capital', category='Capital In'`
  - 076 run twice → no duplicates
  - deleting a tenant → the client remains with `tenant_id NULL`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `customers.js`. `suggestForText`: lower-case, strip non-letters, then the larger of character-trigram Jaccard over the joined string and token overlap.
- [ ] **Step 4: Implement** `076`, the provisioner hook (`try { await ensureForTenant(pool, tenant) } catch (e) { console.error('[Provisioner] billing customer', e) }`), and the client controller fields + `statement`.
- [ ] **Step 5: Run.** Expected: PASS.
- [ ] **Step 6: Commit** `anu: billing customers, backfill 076, provisioner hook`.

### Task 5: Invoices

**Files:**
- Create: `services/billing/invoices.js`, `services/billing/settings.js`
- Test: `tests/billing/invoices.test.js`

**Interfaces:**
- Consumes: Tasks 2–4.
- Produces:
  - `loadSettings(db):{legal_name,address,state,state_code,pan,gstin,bank_details,upi_id,invoice_prefix,default_due_days,default_tax_rate,auto_reminder}`
  - `saveSettings(db, patch)`
  - `createDraft(db, {clientId, tenantId?, recurringChargeId?, invoiceDate, dueDate, periodStart?, periodEnd?, notes?, lines:[{description, revenueLine, quantity, rate, taxRate?}]}, userId):id`
  - `updateDraft(db, id, sameShape)`, `deleteDraft(db, id)`
  - `issue(db, id, userId):invoice`
  - `voidInvoice(db, id, reason, userId)`
  - `createCreditNote(db, invoiceId, {date, amount, reason}, userId):id`
  - `recompute(conn, invoiceId):{status, balance}`
  - `getInvoice(db, id):invoice` with `lines`, `allocations`, `credit_notes`, `overdue` (`balance>0 && due_date<today`)
  - `createDraftFromCharge(db, charge, today):id|null` (null on the duplicate-key error)
  - `autoInvoiceForPayment(conn, {tenantId, clientId, amount, date, description}):invoiceId` (issued directly)
  - Errors are thrown as `BillingError(status, message, field)`.

- [ ] **Step 1: Failing DB tests**, one per spec row:
  - AC6: delete a draft → series unchanged; `updateDraft` on an issued invoice → `BillingError` 409
  - AC7: settings without gstin → `is_tax_invoice=0`, tax 0; gstin `03…` with seller state `03` and buyer `03` → cgst/sgst; buyer `07` → igst
  - AC11: void without payments → `status='void'`, number kept; void with an allocation → 409
  - AC12: ₹500 credit note on ₹3,000 → balance 2500, number `NPX-CN/26-27/0001`; credit note larger than the balance → 400 `field:'amount'`
  - snapshot: change the client address after issue → `bill_to` unchanged
  - settings gate: issue with an empty `legal_name` → 409 `{ settings_url:'/billing/settings' }`
  - validation: no lines → 400 `field:'lines'`; description of 501 chars → 400
  - AC3 part: `createDraftFromCharge` twice for the same period → second returns `null`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `settings.js` (read/write `settings` rows with `setting_key LIKE 'billing_%'`) and `invoices.js`. `issue` runs in `withTx`: lock the invoice row, require the settings, `computeTotals`, `nextNumber`, freeze `seller` and `bill_to` JSON, set `status='issued'` and `balance=total`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `anu: billing invoices, credit notes, settings`.

### Task 6: Receipts

**Files:**
- Create: `services/billing/receipts.js`
- Test: `tests/billing/receipts.test.js`

**Interfaces:**
- Consumes: `recompute`, `withTx`, `creditOf`.
- Produces:
  - `record(db, {clientId, receivedOn, amount, method, reference?, notes?, allocations:[{invoiceId, amount}], idempotencyKey?, razorpayPaymentId?, fee?:{amount, date}, legacyExpenseId?, revenueLine?, isLegacy?}, userId):receipt`. Returns the existing receipt when the `idempotencyKey` or `razorpayPaymentId` already exists.
  - `voidReceipt(db, id, userId)`
  - `allocateCredit(db, {receiptId, invoiceId, amount})`
  - `METHOD_ACCOUNT = {upi:'upi', cash:'cash', bank_transfer:'bank', card:'bank', razorpay:'bank', other:'other'}`
  - Deposit row: `type='deposit'`, category `Client Payment` (`Subscription Revenue` when every allocated line is `crm_subscription`), `vendor` = client name, `client_id`, `source_type='receipt'`, `source_id`, `status='approved'`. With `legacyExpenseId`, link that row instead of inserting one.

- [ ] **Step 1: Failing DB tests**:
  - AC8: ₹1,000 against ₹3,000 → `partially_paid`, balance 2000, one deposit with `source_id`, `account='upi'`
  - AC9: ₹5,000 against ₹3,000 → paid; `creditOf`=2000; `allocateCredit` to a new ₹1,500 invoice → paid, credit 500
  - allocation over a balance, or allocations summing above the receipt → 400
  - the same `idempotencyKey` twice → one receipt, the same id returned
  - `receipt totals are numbers`: `typeof invoice.balance === 'number'` and `creditOf` returns a number
  - fee: `fee:{amount:195}` → one Banking & Finance expense with `source_type='receipt'`, account bank
  - `void receipt reverses invoice and finance`: after void, the invoice is `issued` with balance 3000, the deposit and fee expense have `deleted_at` set, and the credit returns to its previous value
  - legacy: `isLegacy:true, legacyExpenseId` → that expense gets linked, no new deposit, `creditOf` unchanged
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** in one `withTx`. Lock the target invoices `FOR UPDATE` before checking their balances.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `anu: billing receipts and finance posting`.

### Task 7: Finance Tracker changes

**Files:**
- Modify: `controllers/expense.controller.js` (`TYPES`, `create`, `update`, `delete`, `bulkDelete`, `restore`, `getStats` balance and net)
- Test: `tests/billing/expenseGuards.test.js` (fake `pool`, like `metaLeadToAdmin.test.js`)

**Interfaces:**
- Produces: 409 `{ error:'Linked to a billing payment', receipt_id }` on receipt-linked rows. 400 `{ field:'client_id' }` for a customer-category deposit with no `client_id`. `getStats` adds `capital: { in, out }` and excludes capital from `net`.

- [ ] **Step 1: Failing tests**:
  - AC13: update, delete and bulk-delete on a row with `source_type='receipt'` → 409
  - AC2: a deposit with category `Client Payment` and no client_id → 400
  - AC14: Capital In 2000 + Capital Out 500 → account balance +1500, `net` excludes both
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Stats SQL as in the spec "Capital direction" line.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `anu: finance tracker capital type and billing locks`.

### Task 8: Delivery (PDF, email, payment link)

**Files:**
- Create: `services/billing/delivery.js`
- Modify: `services/razorpay.service.js` (add `createAmountPaymentLink`)
- Test: `tests/billing/delivery.test.js` (fake deps)

**Interfaces:**
- Produces:
  - `RazorpayService.createAmountPaymentLink({ amount, description, customer, notes }):{id, short_url}`, with `amount` in rupees converted to `Math.round(amount*100)` paise.
  - `sendInvoice(deps:{pool, razorpay, pdf, email, templates}, invoiceId):{sent_at?, send_error?, payment_link_url?}`
  - `ensurePaymentLink(deps, invoiceId):url|null`
  - `sendReminder(deps, clientId):{sent:boolean, invoices:number}`
  - Link notes: `{ invoice_id, client_id, tenant_id?, source:'billing_invoice' }`.
  - PDF uses the existing `invoice` document template variables (`tenant.controller.js` 1408–1426 lists them) filled from the frozen `seller` / `bill_to` / lines, with `payment_instructions` = link + `bank_details` + `upi_id`.

- [ ] **Step 1: Failing tests**:
  - AC4: a ₹7,000 invoice → fake razorpay called with `amount:7000`, which becomes 700000 paise; PDF vars and email html contain `7,000.00`
  - Razorpay throws → email still sent without a link, `send_error` mentions the link, status stays issued
  - SMTP throws → `send_error` set; a second `sendInvoice` succeeds and clears it
  - a customer with no email → `send_error:'Customer has no email'`, email not called
  - `sendReminder` with 2 overdue invoices → one email listing both
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `anu: billing invoice delivery and amount payment link`.

### Task 9: Razorpay webhook into billing

**Files:**
- Create: `services/billing/gateway.js`
- Modify: `controllers/webhook.controller.js` (`handlePaymentLinkPaid`, `handlePaymentCaptured`, `handleSubscriptionCharged`: call `gateway.handleRazorpayPayment` before the existing logic; skip `activateTenantAccess` when `notes.invoice_id` is present)
- Test: `tests/billing/gateway.test.js`

**Interfaces:**
- Consumes: `record`, `autoInvoiceForPayment`, `ensureForTenant`, `addCycle`.
- Produces: `handleRazorpayPayment(db, { payment:{id, amount (paise), fee?, tax?, created_at, method}, notes }):{receiptId, invoiceId}|null`.
  - With `notes.invoice_id` → receipt allocated to that invoice.
  - With `notes.tenant_id` only → `autoInvoiceForPayment` + receipt, and advance the tenant's active charge by one cycle.
  - Neither → null.

- [ ] **Step 1: Failing DB tests**:
  - AC10: the same payment_link.paid payload ×2, then payment.captured with the same payment id → one receipt
  - non-invoice self-checkout → one issued invoice + receipt; the active charge's `next_invoice_date` moves one cycle
  - payment `fee: 16500, tax: 3000` (paise) → one fee expense of ₹195.00 linked to the receipt
  - AC21: a suspended tenant's invoice paid by link → tenant status unchanged; a provisioner fake is not called (controller-level test with fake deps)
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `anu: razorpay payments post billing receipts`.

### Task 10: Billing worker

**Files:**
- Create: `workers/billingWorker.js`
- Modify: `server.js` (after the `planLifecycleWorker` line: `require('./workers/billingWorker').start(60000);`)
- Test: `tests/billing/billingWorker.test.js`

**Interfaces:**
- Produces: `runOnce(deps:{pool, today, delivery}):{drafts:number, reminders:number}` and `start(ms)`, debounced by IST date key like `planLifecycleWorker.js`. Reminders run only when setting `auto_reminder='1'`.

- [ ] **Step 1: Failing DB tests**:
  - AC3: a charge due on `today` (injected `'2026-12-17'`) → 1 draft with the `periodFor` period, `next_invoice_date='2027-01-17'`; second run → 0
  - inactive charge → no draft
  - AC19: an invoice with `due_date` = today−3 and balance>0 → one reminder, `reminder_sent_at` set; second run → 0; a paid invoice → 0
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** One charge's failure is logged and does not stop the others.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `anu: billing worker for drafts and reminders`.

### Task 11: Reports and CSV exports

**Files:**
- Create: `services/billing/reports.js`
- Test: `tests/billing/reports.test.js`

**Interfaces:**
- Produces:
  - `dues(db, {today, clientId?}):[{client_id, name, current, b0_30, b31_60, b61_90, b90, total}]`
  - `collections(db, {from, to, clientId?, revenueLine?}):{byMonth:[{month, amount}], byClient, byLine}`
  - `profit(db, {from, to, basis:'invoiced'|'received'}):{byMonth:[{month, income, expense, profit}], byLine, capital:{in, out}}`
  - `gstThreshold(db, {today}):{fy, turnover, limit:2000000, warnAt:1500000, warn:boolean}`
  - `unlinkedDeposits(db):number`
  - `salesRegisterCsv(db, {from, to}):string` with columns `Number,Date,Customer,GSTIN,Taxable,CGST,SGST,IGST,Total,Status`, credit notes negative, void excluded
  - `receiptsRegisterCsv`
  - `expenseRegisterCsv` with columns `Date,Vendor,Category,Description,Amount,GST,Account,Method`, approved only
  - Every CSV starts with `﻿`.

- [ ] **Step 1: Failing DB tests**:
  - AC15: bucket totals equal the sum of open balances
  - AC16: FY 26-27 includes 2027-03-31 and excludes 2027-04-01; credit note row −500; void excluded
  - AC17: turnover 1499999 → `warn:false`, 1500000 → `true`
  - AC14: capital not in profit income
  - legacy receipts appear in `collections`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** with SQL aggregates and dates as strings.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `anu: billing reports and CA exports`.

### Task 12: API surface

**Files:**
- Create: `controllers/invoicing.controller.js`
- Modify: `routes/billing.routes.js` (add every route from the spec API table after `router.use(isAdmin)`), `routes/tenant.routes.js` and `controllers/tenant.controller.js` (delete `send-billing-invoice` and `mark-paid` and their handlers)
- Test: `tests/billing/api.test.js` (supertest is not installed: mount the router on an `express()` app with `http` and `fetch` on an ephemeral port, faking `auth`/`isAdmin` through `require.cache`)

**Interfaces:**
- Consumes: Tasks 4–11.
- Produces: the HTTP API exactly as the spec table, including `GET /legacy-deposits` (deposits of the customer categories with `client_id IS NULL AND source_id IS NULL`, each with `suggestions`), `POST /legacy-deposits/:expenseId/link {client_id, revenue_line}` → `record({isLegacy:true, legacyExpenseId, …})`, and `GET /summary/tenant/:tenantId`. The controller maps `BillingError` to `res.status(e.status).json({ error:e.message, field:e.field, ...e.extra })`.

- [ ] **Step 1: Failing tests**:
  - no token → 401; non-admin → 403 on `GET /api/billing/invoices`
  - `rejects non-numeric amounts`: `POST /receipts` with amount `"1,000"`, `"₹500"`, `""` → 400 `field:'amount'`
  - AC20: `POST /legacy-deposits/:id/link` → 200, and the row is gone from `GET /legacy-deposits`
  - AC18 data: `GET /summary/tenant/:id` returns `{client, charge, next_invoice_date, balance, overdue, last_receipt}`
  - `POST /tenants/:id/mark-paid` → 404
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the controller with thin handlers: parse, call the service, return JSON.
- [ ] **Step 4: Run** `npm test` (full suite, with and without `BILLING_TEST_DB`). Expected: PASS.
- [ ] **Step 5: Commit** `anu: billing API routes; remove old tenant invoice and mark-paid`.

---

## Admin (Nexspire-admin)

### Task 13: API client, CustomerSelect, nav

**Files:**
- Modify: `src/api/index.js` (extend `billingAPI` with one method per spec endpoint: `listInvoices, getInvoice, createInvoice, updateInvoice, deleteInvoice, issueInvoice, issueInvoices, sendInvoice, paymentLink, voidInvoice, creditNote, invoicePdfUrl, listReceipts, recordReceipt, voidReceipt, allocateCredit, listCharges, createCharge, updateCharge, getSettings, saveSettings, remindClient, legacyDeposits, linkDeposit, reports{dues,collections,profit,gstThreshold}, exportUrl(kind, params), tenantSummary`), `src/components/layout/navConfig.js` (Billing group: Invoices `/billing/invoices`, Payments `/billing/payments`, Recurring `/billing/recurring`, Reports `/billing/reports`, Razorpay log `/transactions`; rename Expenses → Finance Tracker), `src/App.jsx` (lazy routes)
- Create: `src/components/billing/CustomerSelect.jsx`, `src/pages/billing/format.js`
- Test: `src/components/billing/__tests__/CustomerSelect.test.jsx`

**Interfaces:**
- Produces: `<CustomerSelect value={clientId|null} onChange={(clientId, client) => …} required? />`. It is an Input with a filtered list from `useQuery(['clients'])`, keyboard up/down/enter, and no free-text commit. `format.js` provides `inr(n)` and `statusTone(status)`.

- [ ] **Step 1: Failing test**: typing "verm" lists the 2 Verma clients; Enter selects the first and calls `onChange(id, client)`; blur with typed text that is not a client clears the input and leaves `value` null.
- [ ] **Step 2: Run** `npm test -- CustomerSelect`. Expected: FAIL.
- [ ] **Step 3: Implement**, plus the API methods, nav and routes (placeholder pages for routes whose tasks come later).
- [ ] **Step 4: Run** `npm test && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `anu: billing api client, CustomerSelect, nav`.

### Task 14: Invoices pages

**Files:**
- Create: `src/pages/billing/Invoices.jsx`, `src/pages/billing/InvoiceEditor.jsx`, `src/pages/billing/InvoiceDetail.jsx`
- Test: `src/pages/billing/__tests__/InvoiceEditor.test.jsx`

**Interfaces:**
- Consumes: Task 13 `billingAPI`, `CustomerSelect`, `inr`.
- Produces: routes `/billing/invoices`, `/billing/invoices/new`, `/billing/invoices/:id`. The list tabs and bulk issue are as in the spec Frontend section. Detail actions: Send, Copy link, Record payment (opens the Task 15 dialog), Credit note, Void (ConfirmDialog), Download PDF. A 409 `settings_url` error shows a toast with a link to `/billing/settings`.

- [ ] **Step 1: Failing test**: the editor's live total for 2 lines (1 × 1000, 2 × 250) shows `₹1,500.00`; Save is disabled with no customer.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, with loading/empty/error states via `QueryState`/`EmptyState`.
- [ ] **Step 4: Run** `npm test && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `anu: billing invoices pages`.

### Task 15: Record payment and Payments page

**Files:**
- Create: `src/pages/billing/allocate.js`, `src/pages/billing/RecordPaymentDialog.jsx`, `src/pages/billing/Payments.jsx`
- Test: `src/pages/billing/__tests__/allocate.test.js`

**Interfaces:**
- Produces: `fillAllocations(openInvoices:[{id, invoice_date, balance}], amount):{allocations:[{invoiceId, amount}], credit}`, filling oldest first. `<RecordPaymentDialog open clientId? invoiceId? onClose />` sends `idempotency_key` from `crypto.randomUUID()`, created once per dialog open.

- [ ] **Step 1: Failing tests**: `fillAllocations([{id:1,balance:1000,invoice_date:'2026-11-01'},{id:2,balance:3000,invoice_date:'2026-12-01'}], 2500)` → `[{1,1000},{2,1500}]`, credit 0; amount 5000 → credit 1000.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the helper, the dialog (editable allocation rows, a "kept as credit" line) and the Payments list with void.
- [ ] **Step 4: Run** `npm test && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `anu: record payment dialog and payments page`.

### Task 16: Recurring charges and billing settings pages

**Files:**
- Create: `src/pages/billing/Recurring.jsx`, `src/pages/billing/BillingSettings.jsx`
- Test: none beyond lint. These are forms over tested endpoints, checked in Task 20.

- [ ] **Step 1: Implement** Recurring: a table with inline amount/cycle/timing/next date edit and an active Switch; "New charge" uses `CustomerSelect`. Settings: a form for every `billing_*` key. When a GSTIN is entered, it shows the warning text from the spec ("From now, new invoices add 18% GST on top of each charge.").
- [ ] **Step 2: Run** `npm run lint && npm run build`. Expected: PASS.
- [ ] **Step 3: Commit** `anu: recurring charges and billing settings pages`.

### Task 17: Reports page

**Files:**
- Create: `src/pages/billing/Reports.jsx`
- Test: none beyond lint. The numbers come from Task 11, already tested.

- [ ] **Step 1: Implement**: filters (FY select, month range, customer, revenue line); Dues table; Collections and Profit as Recharts bars with `ChartTooltip`; a basis toggle; a GST threshold bar (warn colour at `warn`); export buttons using `billingAPI.exportUrl`; an "N unlinked deposits" banner linking to `/billing/link-deposits`.
- [ ] **Step 2: Run** `npm run lint && npm run build`. Expected: PASS.
- [ ] **Step 3: Commit** `anu: billing reports page`.

### Task 18: Tenant detail

**Files:**
- Create: `src/pages/tenants/detail/OverviewBillingCard.jsx`
- Modify: the tenant Overview component (the one rendering the Domains/Infrastructure panels in `src/pages/tenants/detail/`), `src/pages/tenants/detail/BillingTab.jsx` (rewrite)
- Test: `src/pages/tenants/detail/__tests__/OverviewBillingCard.test.jsx`

**Interfaces:**
- Consumes: `billingAPI.tenantSummary`, `listInvoices({tenant_id})`, `listReceipts({client_id})`, `RecordPaymentDialog`, Recurring row editor logic.
- Produces: the card shows customer link, `₹amount / cycle`, next invoice date, owed (red when `overdue`), and last payment date + amount. With no charge, it shows "No recurring charge" + a "Set up billing" link to the Billing tab.

- [ ] **Step 1: Failing test**: given a summary `{balance:2000, overdue:true, last_receipt:{amount:1000, received_on:'2026-12-17'}}`, the card renders `₹2,000.00` with the danger class and `17 Dec 2026`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the card and the BillingTab. The old "Edit trial and billing" plan/status/trial fields stay. Remove "Manual amount", "Mark paid" and "Send billing invoice". The subscription actions render only when `sub` exists.
- [ ] **Step 4: Run** `npm test && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `anu: tenant billing card and billing tab rewrite`.

### Task 19: Clients, Finance Tracker, link deposits, dashboard

**Files:**
- Modify: the Clients form and detail pages under `src/pages/clients/` (billing fields; Statement tab with "Send reminder"), `src/pages/expenses/Expenses.jsx` (customer categories use `CustomerSelect`, which sets `client_id`; a `Capital` type toggle with Capital In/Out; receipt-linked rows show a lock and "Open payment" instead of edit/delete), `src/pages/Dashboard*` (revenue tile → collections this month from `reports.collections`; GST banner from `gstThreshold.warn`)
- Create: `src/pages/billing/LinkDeposits.jsx`
- Test: none beyond lint/build. Behaviour is covered by backend Tasks 6, 7, 11 and 12, and checked in Task 20.

- [ ] **Step 1: Implement** the four changes. LinkDeposits shows one row per deposit with the top suggestion preselected in a `CustomerSelect`, a revenue line select and Confirm. Each row leaves the list on success.
- [ ] **Step 2: Run** `npm test && npm run lint && npm run build`. Expected: PASS.
- [ ] **Step 3: Commit** `anu: clients billing fields, finance tracker links, link deposits, dashboard`.

---

### Task 20: Review, local check, PRs

- [ ] **Step 1:** `pr-test-analyzer` on both branch diffs, giving it this plan and the spec paths. Add the missing tests that matter.
- [ ] **Step 2:** `/code-review high` (money). Fix the real findings.
- [ ] **Step 3:** Run backend + admin locally against a copy DB (never prod). Walk the flow as a user: settings → turn on the Verma Advertising charge → worker draft → issue → send (SMTP + Razorpay faked or test mode) → record a UPI part payment → overpay to credit → credit note → link 3 old deposits → Reports + all 3 CSVs → tenant card. Take before/after screenshots of the tenant Billing tab, Overview and Finance Tracker.
- [ ] **Step 4:** Both PRs. Back up prod `nexspire_solutions` before merging (prod auto-deploy runs 075/076). Deploy the backend first, then the admin right after.
- [ ] **Step 5:** `/qa admin-billing` on localhost. Log the work in `nexcrm-agents/memory.md`.
