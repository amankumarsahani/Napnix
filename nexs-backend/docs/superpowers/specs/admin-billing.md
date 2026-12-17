# Napnix billing: customers, invoices, collections, reports - Technical design

Status: Final
Requirement doc: docs/requirements/admin-billing.md

## Summary
Add a billing module to nexs-backend (the master `nexspire_solutions` DB) and Nexspire-admin. The existing `clients` table becomes the single customer list, linked 1:1 to tenants. New tables hold recurring charges, invoices, credit notes, receipts (payments in) and their allocations to invoices. Recording a receipt writes its Finance Tracker deposit in the same DB transaction, so money is entered once. A daily worker creates draft invoices from recurring charges and sends one overdue reminder. Reports and CA exports read only these tables plus `expenses`. Existing `payments` stays as the raw Razorpay log.

## Design

### Backend (nexs-backend)
New, under `services/billing/`. Each service takes its deps (`pool` etc.) as an argument, like `services/metaLeadToAdmin.js`, so tests can pass fakes.

| File | Job |
|---|---|
| `money.js` | Pure helpers: `round2`, `fyOf(date)` → `'26-27'`, `formatNumber(prefix, fy, n)`, `taxSplit(lines, sellerStateCode, buyerStateCode, gstinSet)`, `invoiceStatus(total, paid, credited)`, `ageBucket(dueDate, today)`, `nextChargeDate(date, cycle, anchorDay)` |
| `numbering.js` | `nextNumber(conn, kind, date)`: in the caller's transaction, `INSERT IGNORE` the `(kind, fy)` row, then `SELECT next_no … FOR UPDATE`, increment, return the formatted number |
| `customers.js` | `ensureForTenant(tenant)` (idempotent on `clients.tenant_id`), `suggestForText(text)` (lower-case, strip non-letters, token overlap score against client name/company/billing_name) |
| `invoices.js` | `createDraft`, `updateDraft`, `deleteDraft`, `issue` (number, seller and bill-to snapshot, tax, totals, all in one transaction), `void`, `createCreditNote`, `recompute(conn, invoiceId)` (paid/credited/balance/status) |
| `receipts.js` | `record({clientId, amount, method, allocations, idempotencyKey, razorpayPaymentId, legacyExpenseId})`: one transaction inserts the receipt and its allocations, recomputes each invoice, and inserts or links the `expenses` deposit (`source_type='receipt'`). `voidReceipt` reverses all three. `allocateCredit(receiptId, invoiceId, amount)` |
| `delivery.js` | `sendInvoice(invoiceId)`: Razorpay link for the balance (new `RazorpayService.createAmountPaymentLink`, below), PDF from the existing `invoice` document template via `pdfService`, email via `emailService`. Writes `sent_at` or `send_error`. `sendReminder(clientId)` |
| `reports.js` | `dues`, `collections`, `profit({basis: 'invoiced' \| 'received'})`, `gstThreshold`, CSV builders `salesRegister`, `receiptsRegister`, `expenseRegister` |

New controller `controllers/invoicing.controller.js` and routes added to `routes/billing.routes.js` after its existing `auth` + `isAdmin` (paths below). New worker `workers/billingWorker.js` (registered in `server.js`), debounced to once per IST day like `planLifecycleWorker.js`: (1) for each active charge with `next_invoice_date <= today`, create the draft and advance the date; (2) for each invoice with `due_date + 3 <= today`, balance > 0 and `reminder_sent_at IS NULL`, send a reminder and stamp it.

Changes to existing code:
- `services/razorpay.service.js`: add `createAmountPaymentLink({ amount, description, customer, notes })`. It takes an explicit amount and does not resolve the plan. `createHostedPaymentLink` stays for the public pricing page.
- `controllers/webhook.controller.js`: in `handlePaymentLinkPaid` and `handlePaymentCaptured`, when `notes.invoice_id` is present, call `receipts.record({ method: 'razorpay', razorpayPaymentId, allocations: [{invoiceId, amount}] })` (idempotent on `razorpay_payment_id`). It does not call `activateTenantAccess`: invoice payments never change tenant access. Plan self-checkout payments (no `invoice_id`) keep calling it as today. Continue to write the `payments` log row.
- `controllers/tenant.controller.js`: remove `sendBillingInvoice` and `markPaid` and their routes. The admin UI uses invoices and receipts instead. `sendPaymentLink` and `endTrialAndRequestPayment` stay (plan self-checkout).
- `services/provisioner.js`: after the tenant row exists, `customers.ensureForTenant(tenant)`. Non-fatal, logged, same as step 10.1.
- `controllers/expense.controller.js`: `TYPES` adds `'capital'`. `update`, `delete`, `bulkDelete`, `restore` return 409 `{ error, receipt_id }` for rows with `source_type='receipt'`. `create` of a deposit with category in `Client Payment | Subscription Revenue | Sales` requires `client_id`. `getStats` keeps capital out of `net` and returns it as `capital`.
- `controllers/client.controller.js`: accept and return the new billing fields. `GET /clients/:id/statement` returns invoices, credit notes, receipts, credit balance.
- All "today" and FY logic uses `utils/businessClock.js` (IST), never `new Date()`.

### Flow
Recurring charge → (worker) draft invoice → Anu reviews → issue (number) → send (PDF, email, link) → receipt (manual or Razorpay webhook) → allocation → invoice status, plus the Finance deposit → reports.

## API
All under `/api/billing`. Admin only (existing `auth` + `isAdmin`). Errors use `{ error, field? }` with 400 (validation), 404, 409 (state conflict).

| Method, path | Request | Response |
|---|---|---|
| GET `/settings` · PUT `/settings` | legal_name, address, state, state_code, pan, gstin, bank_details, upi_id, invoice_prefix, default_due_days, default_tax_rate, auto_reminder | settings object |
| GET `/charges?client_id&tenant_id` · POST `/charges` · PATCH `/charges/:id` | client_id, tenant_id?, description, revenue_line, amount, cycle, anchor_day, next_invoice_date, active | charge |
| GET `/invoices?status&client_id&tenant_id&from&to&overdue&page` | | `{ data, total }`, each with balance and overdue flag |
| POST `/invoices` · PATCH `/invoices/:id` · DELETE `/invoices/:id` | client_id, invoice_date, due_date, period_start/end, notes, lines[{description, revenue_line, quantity, rate, tax_rate?}] | invoice. PATCH/DELETE return 409 unless draft |
| GET `/invoices/:id` · GET `/invoices/:id/pdf` | | invoice with lines, allocations, credit notes · PDF |
| POST `/invoices/:id/issue` · POST `/invoices/issue-bulk` `{ids}` | | issued invoice(s); bulk reports per-id result |
| POST `/invoices/:id/send` · POST `/invoices/:id/payment-link` | | `{ sent_at \| send_error, payment_link_url }` |
| POST `/invoices/:id/void` `{reason}` | | 409 if any allocation or credit note |
| POST `/invoices/:id/credit-notes` `{date, amount, reason}` | | credit note. 400 if amount > balance |
| GET `/receipts?client_id&from&to&page` · POST `/receipts` · POST `/receipts/:id/void` | client_id, received_on, amount, method, reference, notes, allocations[{invoice_id, amount}], idempotency_key | receipt with allocations. 400 if allocations exceed the receipt or an invoice balance |
| POST `/receipts/:id/allocate` `{invoice_id, amount}` | | allocation (uses customer credit) |
| POST `/clients/:id/remind` | | `{ sent, invoices }` |
| GET `/legacy-deposits` · POST `/legacy-deposits/:expenseId/link` `{client_id, revenue_line}` | | rows with `suggestions[{client_id, name, score}]` · receipt |
| GET `/reports/dues` · `/reports/collections` · `/reports/profit?basis` · `/reports/gst-threshold` | from, to, fy, client_id, revenue_line | JSON |
| GET `/exports/sales.csv` · `/exports/receipts.csv` · `/exports/expenses.csv` | fy or from/to | CSV (UTF-8 BOM, for Excel) |
| GET `/summary/tenant/:tenantId` | | `{ client, charge, next_invoice_date, balance, overdue, last_receipt }` for the Overview card |

Webhook: `POST /api/webhooks/razorpay` (existing), as described above.

## Data
Migration `075_billing_core.sql`:

- `clients` add `tenant_id INT NULL UNIQUE` (FK `tenants.id` ON DELETE SET NULL), `billing_name VARCHAR(255)`, `billing_address TEXT`, `state VARCHAR(50)`, `state_code CHAR(2)`, `gstin VARCHAR(15)`.
- `recurring_charges`: id, client_id FK, tenant_id NULL FK, description VARCHAR(500), revenue_line ENUM('crm_subscription','ads_management','web_services','other'), amount DECIMAL(12,2), cycle ENUM('monthly','quarterly','yearly'), anchor_day TINYINT, next_invoice_date DATE, active TINYINT, created_by, timestamps. INDEX(active, next_invoice_date).
- `billing_series`: kind ENUM('invoice','credit_note'), fy CHAR(5), next_no INT, PRIMARY KEY(kind, fy).
- `invoices`: id, number VARCHAR(30) UNIQUE NULL, client_id FK, tenant_id NULL, recurring_charge_id NULL, status ENUM('draft','issued','partially_paid','paid','void'), invoice_date, due_date, period_start, period_end, is_tax_invoice, seller JSON, bill_to JSON, subtotal, cgst, sgst, igst, total, amount_paid, amount_credited, balance (all DECIMAL(12,2)), notes, payment_link_id, payment_link_url, sent_at, send_error, reminder_sent_at, voided_at, void_reason, created_by, timestamps. UNIQUE(recurring_charge_id, period_start) so the worker cannot make a duplicate draft. INDEX(client_id, status), INDEX(status, due_date).
- `invoice_items`: id, invoice_id FK CASCADE, sort, description VARCHAR(500), revenue_line, quantity DECIMAL(10,2), rate, amount, tax_rate DECIMAL(5,2) DEFAULT 0, cgst, sgst, igst.
- `credit_notes`: id, number UNIQUE, invoice_id FK, client_id, note_date, reason, taxable, cgst, sgst, igst, total, created_by, created_at.
- `receipts`: id, client_id FK, received_on DATE, amount, method ENUM('upi','cash','bank_transfer','card','razorpay','other'), reference, razorpay_payment_id UNIQUE NULL, idempotency_key UNIQUE NULL, is_legacy, revenue_line NULL (only for unallocated or legacy money), notes, voided_at, created_by, created_at.
- `receipt_allocations`: id, receipt_id FK, invoice_id FK, amount, UNIQUE(receipt_id, invoice_id).
- `expenses`: type ENUM adds 'capital'. Add `client_id INT NULL`, `source_type ENUM('receipt') NULL`, `source_id INT NULL`, UNIQUE(source_type, source_id, type) (one deposit plus at most one Razorpay fee expense per receipt).
- `settings` rows, category `billing`, seeded empty: `billing_legal_name`, `billing_address`, `billing_state`, `billing_state_code`, `billing_pan`, `billing_gstin`, `billing_bank_details`, `billing_upi_id`, `billing_invoice_prefix`='NPX', `billing_default_due_days`='7', `billing_default_tax_rate`='18', `billing_auto_reminder`='1'.

Customer credit = SUM(receipts.amount, not voided, `is_legacy = 0`) − SUM(allocations) per client. It is computed, not stored. Legacy receipts are settled money with no invoice. They count in collections and the receipts register, but never as credit. *(Builder's call.)*

`recurring_charges` also gets `timing ENUM('advance','arrears')`. With `advance`, the invoice dated `next_invoice_date` covers the period starting that day (CRM subscriptions). With `arrears`, it covers the period ending the day before (ads and services, billed after the month). The default comes from `revenue_line`: `crm_subscription` → advance, everything else → arrears. *(Builder's call.)*

No table-name clashes: `invoices`, `invoice_items`, `receipts`, `receipt_allocations`, `credit_notes`, `recurring_charges` and `billing_series` do not exist in `nexspire_solutions`. `crm_invoices` and the legal-industry `invoice_items` are tenant-DB schemas only.

Migration `076_billing_backfill.js` (idempotent):
1. A client for each tenant without one: name = business_name or name, plus email and phone, `tenant_id` set.
2. A recurring charge for each tenant with `status='active'`: amount = plan `price_monthly`, timing `advance`, `next_invoice_date` = 1st of next month IST, anchor_day 1, `active = 0`. Anu checks the amount and date, then turns it on, so no invoice goes out by surprise. *(Builder's call.)*
3. `UPDATE expenses SET type='capital', category='Capital In' WHERE type='deposit' AND category='Grant / Investment'`.
4. `UPDATE payments SET status='success', payment_method='upi', notes=JSON_SET(COALESCE(notes,'{}'), '$.settled_note', 'Paid by UPI; counted via linked Finance deposit') WHERE invoice_number IN ('INV-T61-202606-841238','INV-T61-202604-644049') AND status='pending'`. No receipt is created for them: the UPI money is already in Finance deposits and enters billing when Anu links those, so creating one here would count it twice.

Old deposits are linked by hand through `/legacy-deposits`, not by the migration.

**Capital direction.** Capital entries use category `Capital In` (partner puts money in, adds to the account balance) or `Capital Out` (drawings, subtracts). `getStats` balance becomes `SUM(CASE WHEN type='deposit' OR (type='capital' AND category='Capital In') THEN amount ELSE -amount END)`. *(Builder's call.)*

**Receipt → Finance account.** The method maps to `expenses.account`: upi → upi, cash → cash, bank_transfer / card / razorpay → bank. *(Builder's call.)*

**Razorpay fees.** The receipt records the gross amount the customer paid. When the webhook payment entity has a `fee`, the same transaction writes an approved expense (category Banking & Finance, account bank, vendor Razorpay, `source_type='receipt'`, `source_id` = the receipt) for the `fee` amount, dated the payment date. Razorpay's `fee` already includes its GST (`tax` is a part of `fee`), so `tax` is not added. The unique key is widened to `(source_type, source_id, type)`. *(Builder's call.)*

**Other Razorpay money.** Any successful Razorpay payment that has `notes.tenant_id` but no `notes.invoice_id` gets the same treatment: plan self-checkout (`sendPaymentLink`, `endTrialAndRequestPayment`, public `/billing/payment-link`) and `subscription.charged`. In one transaction it creates an issued invoice for that amount (line: plan name + cycle, revenue line `crm_subscription`) and a receipt allocated to it. So every rupee lands in the registers. If that tenant has an active recurring charge, its `next_invoice_date` moves one cycle ahead, so the tenant is not billed twice for the same period. Admin stops creating new Razorpay subscriptions; existing ones keep working through this path. *(Builder's call.)*

**Tax basis after GST registration.** Line `rate` and recurring `amount` are GST-exclusive. Tax is added on top at `tax_rate` (default 18%, the same for every revenue line). When the GSTIN is saved, the settings page warns: "From now, new invoices add 18% GST on top of each charge." *(Builder's call.)* Ad spend that is passed through to the customer is out of scope (requirement doc).

## Config
Billing settings rows (above). Saving a GSTIN turns on tax invoices for invoices issued after that. No env keys are added: Razorpay, SMTP and PDF use the existing ones. No feature flag: admin-only, and the worker does nothing until a charge is active.

## Frontend (Nexspire-admin)
- Nav: a new **Billing** group with Invoices, Payments, Recurring, Reports, and Razorpay log (the current Transactions page, renamed and moved). Expenses is renamed **Finance Tracker** in nav to match its page title.
- `components/billing/CustomerSelect.jsx`: searchable combobox over `/clients`, built on the house `components/ui` Select/Input. Used by the invoice form, the payment dialog and the Finance Tracker deposit form, where it replaces "From / Source" for customer categories.
- `/billing/invoices`: tabs All / Drafts / Open / Overdue / Paid / Void, totals row, bulk "Issue selected". `/billing/invoices/new` and `/billing/invoices/:id`: editor for drafts. Issued invoices are read-only, with actions Send, Copy link, Record payment, Credit note, Void, Download PDF.
- `RecordPaymentDialog`: customer, date, amount, method, reference. Open invoices are listed oldest first and filled in automatically. The remainder shows as "kept as credit". A per-open `idempotency_key` (uuid) protects against double clicks.
- `/billing/payments`: list with filters and void. `/billing/recurring`: charges table with inline edit and active toggle. `/billing/reports`: Dues, Collections, Profit (basis toggle), GST threshold bar, and Export buttons for the three CSVs. `/billing/link-deposits`: legacy rows, each with its top suggestion preselected, a revenue line, and Confirm. `/billing/settings`: settings form.
- Clients: the form gets the billing fields. Client detail gets a Statement tab (invoices, payments, credit, "Send reminder").
- Tenant detail: `OverviewBillingCard` on Overview, from `/billing/summary/tenant/:id`. `BillingTab` is rewritten: recurring charge editor, invoices and payments for this tenant's client, and the actions. The subscription panel shows only when `sub` exists.
- Dashboard: the "revenue" tile becomes collections this month from receipts, replacing `SUM(projects.budget)`. The GST warning banner shows at ₹15L.
- Every list has loading (Skeleton), empty (EmptyState with the next action), and error (toast plus retry) states. React Query keys are `['billing', …]`. Mutations invalidate `['billing']`, `['tenant', id]` and `['expenses']`.

## Test plan
Backend: `node --test`. Pure helpers get unit tests. Service tests use injected fake deps where the logic is branching. DB-level tests (numbering, transactions, uniqueness) run against a local throwaway DB `nexspire_billing_test` when `BILLING_TEST_DB` is set, and are skipped otherwise. Never against prod. Razorpay, SMTP and PDF are always faked. Frontend: Vitest for `CustomerSelect` and the payment dialog fill-in logic. Browser QA via `/qa admin-billing` on localhost.

| Requirement | Test |
|---|---|
| AC1 customer per tenant | `customers.test.js`: `ensureForTenant` twice → one client. DB test: backfill on 3 tenants → 3 clients with tenant_id |
| AC2 dropdown, no free text | API: POST deposit with category Client Payment and no client_id → 400. Vitest: CustomerSelect offers only existing clients |
| AC3 daily drafts, idempotent | `billingWorker.test.js`: charge due today (IST, server clock in New York) → 1 draft, date advanced. Second run → 0. DB: unique (charge, period_start) rejects a duplicate |
| AC4 custom amount everywhere | `delivery.test.js`: ₹7,000 invoice → fake Razorpay called with amount 700000, PDF vars and email show 7,000.00 |
| AC5 FY numbering | `money.test.js`: `fyOf` for 31 Mar 2027 23:30 IST → 26-27, 1 Apr 2027 00:10 IST → 27-28. DB: two issues → 0001, 0002 |
| AC6 drafts free, issued frozen | DB: delete draft → series unchanged. API: PATCH issued → 409 |
| AC7 tax modes | `money.test.js`: no GSTIN → zero tax; same state → CGST+SGST 9+9; other state → IGST 18; paise rounding |
| AC8 partial payment + deposit | DB: ₹1,000 on ₹3,000 → partially_paid, balance 2,000, one expenses row with source_id |
| AC9 overpay → credit | DB: ₹5,000 vs ₹3,000 → paid, credit 2,000; allocate to the next invoice → credit 0 |
| AC10 webhook once | `webhook.test.js` (fake deps): same payment_link.paid delivered twice, then payment.captured → one receipt |
| AC11 void rules | DB: void without payments ok, number kept. With allocation → 409 |
| AC12 credit note | DB: ₹500 CN → balance 2,500. Sales CSV has a −500 row |
| AC13 locked deposits | API: PATCH/DELETE/bulk-delete on a receipt-linked expense → 409 with receipt_id |
| AC14 capital apart | `expense stats` test: capital excluded from net. `reports.profit` shows capital separately |
| AC15 ageing | `money.test.js` bucket edges (0, 30, 31, 60, 61, 90, 91 days). DB: bucket totals = sum of balances |
| AC16 sales register | `reports.test.js`: FY filter edges, columns, credit notes negative, voided excluded |
| AC17 GST warning | `reports.test.js`: 14,99,999 → no warning, 15,00,000 → warning |
| AC18 tenant card | Vitest: card renders summary values. QA: card matches the Billing tab |
| AC19 one reminder | `billingWorker.test.js`: due+3 → one send. Second run → none. Paid invoice → none |
| AC20 legacy link | `customers.test.js`: "Verma Advertisement" suggests the Verma Advertising client first. DB: link → receipt is_legacy, expense linked, row leaves the list |
| AC21 no auto access change | `webhook.test.js` + DB: suspended tenant's invoice paid by link and by UPI → tenant status unchanged, provisioner not called |
| Legacy receipts not credit | DB: link 2 old deposits → client credit stays 0, collections include them |
| Razorpay fee expense | `gateway.test.js`: payment with fee 165 (tax 30 inside it) → one Banking & Finance expense of ₹165.00 linked to the receipt; replay → still one |
| Non-invoice Razorpay money | `webhook.test.js`: self-checkout payment with tenant_id only → one issued invoice + receipt; active charge date moves one cycle |
| Capital in/out balance | expense stats test: Capital In +2,000 and Capital Out −500 → balance +1,500, net unchanged |
| Settings required | API: issue with empty `billing_legal_name` → 409 `{ error, settings_url }` |
| Edge: invalid input | API validation tests: no lines, amount ≤ 0, over-allocation, 501-char description |
| Edge: auth | API: no token → 401, non-admin → 403 on `/api/billing/invoices` |
| Edge: dates | `nextChargeDate`: anchor 31 → 28/29 Feb, then 31 Mar |
| Edge: Razorpay or email down | `delivery.test.js`: Razorpay throws → invoice issued, email sent without link, send_error notes it. SMTP throws → send_error set, resend works |
| Edge: concurrent issue | DB: 10 parallel `issue` calls → 10 distinct consecutive numbers |
| Edge: double payment click | DB: same idempotency_key twice → one receipt, second returns the first |
| Edge: tenant deleted | DB: delete tenant → client stays with tenant_id NULL, invoices intact |
| Edge: snapshot | DB: change the client address after issue → invoice bill_to unchanged |

## Risks and alternatives
- **Number gaps or duplicates** are the CA's biggest worry. The number is assigned only at issue, inside a transaction with `FOR UPDATE`, and voids keep their number. This is the same pattern as the tenant CN/DN series built for Verma (nexcrm-backend `28a7391`).
- **Double counting income** between receipts and manual deposits: customer-category deposits need a customer, and receipt-linked rows are locked. Old deposits stay outside reports until they are linked. The Reports page shows an "N unlinked deposits" notice linking to the link screen.
- **Tenant access tied to payment**: Anu decided (2026-12-17) that invoice payments of any method never activate or suspend a tenant. Activate and suspend stay manual actions on the tenant. Only plan self-checkout keeps its existing auto-activation.
- **Alternatives not taken**: patching `payments` (no part-payments or credit notes, unfit for the CA); Zoho Books (a second system, API dependency for the tenant page). Both were discussed and rejected by Anu.

## Rollout
1. Back up `nexspire_solutions` (prod auto-deploy runs migrations on push).
2. One backend PR (migrations 075 + 076, services, routes, worker, webhook change) and one admin PR, deployed together. Backend first, since the old endpoints are removed only in that PR and the old UI calls them; deploy the admin straight after.
3. After deploy: Anu fills billing settings, checks and turns on recurring charges, links old deposits, and answers the old `payments` rows question.
4. Roll back: revert both PRs. The new tables are additive and can stay. The `expenses` type change from Grant / Investment to capital is reversed with one UPDATE (in the migration file's comment).

## Open questions
None.
