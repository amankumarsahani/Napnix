# Napnix billing: customers, invoices, collections, reports - Requirements

Status: Final
Technical doc: docs/superpowers/specs/admin-billing.md
Repos: nexs-backend, Nexspire-admin
Ticket: none

## Problem
Napnix bills three kinds of work: Napnix CRM subscriptions (tenants), ad management (e.g. Devbhoomi Architects) and web/consulting work (e.g. Aman Singh Legal). Today none of it is invoiced or linked:

- Money received is typed by hand into Finance Tracker as a "deposit" with a free-text "From" field. One customer appears under many spellings (`Verma`, `Verma advertising`, `Verma Advertisement`, `Rahul verma`), so "who paid what, for which month" cannot be answered.
- Clients has 0 rows. Paying customers exist only as tenants or as text in deposits.
- Tenant "Send billing invoice" writes a `pending` row into `payments` with a random number (`INV-T61-202606-841238`). The two rows in production have been `Pending` since May/June; the money came in as UPI and was typed into Finance separately. A custom invoice amount is printed on the PDF but the Razorpay link charges the plan price.
- Partner contributions (₹2,000/month each from Anu, Manthan, Aman) are saved as "Grant / Investment" deposits and counted in "Net", so the profit number is wrong.
- The tenant detail page shows domains and infrastructure but nothing about money: price, what is owed, last payment.

Anu needs to see cash and dues at a glance. Napnix's CA needs a clean sales register, receipts register and expense register for the LLP's income tax filing, and the same data must support GST once Napnix registers.

## Users
Napnix admin (role `admin`) in Nexspire-admin. Customers receive invoice and reminder emails; they do not log in. Tenants' own CRM is not changed.

## Scope
**Customers**
- One customer list (the existing Clients page). Every tenant has exactly one linked customer, created automatically; ad/web clients are added by hand.
- A customer has billing name, email, phone, billing address, state, and optional GSTIN.
- Every money form (invoice, payment, deposit) picks the customer from a searchable dropdown, never free text.

**Recurring billing**
- A customer can have one or more recurring charges ("CRM Starter ₹1,000/month", "Meta ads management ₹3,000/month"), each with amount, cycle (monthly/quarterly/yearly), next invoice date and optional tenant link.
- A tenant's recurring charge defaults to its plan price and can be overridden (custom deals).
- On each charge's next invoice date, a draft invoice is created. Anu reviews drafts and issues them one by one or all at once. Drafts are never issued or emailed automatically, for any customer (decided by Anu 2026-12-17).

**Invoices**
- Create an invoice for any customer with one or more line items (description, quantity, rate), invoice date, due date and the service period it covers.
- Drafts can be edited or deleted. Issuing assigns the next number in the financial-year series (`NPX/26-27/0001`) and freezes the invoice.
- Statuses: draft, issued, partially paid, paid, void. "Overdue" shows when the due date has passed and something is still owed.
- While Napnix has no GSTIN, invoices are titled "Invoice" and carry no tax. When a GSTIN is saved in billing settings, new invoices become "Tax Invoice" with CGST+SGST (same state) or IGST (other state) per line.
- An issued invoice can be emailed as a PDF, with a Razorpay payment link for the amount still owed and the bank/UPI details from billing settings.
- An issued invoice with no payments can be voided. An invoice with payments is corrected with a credit note (own series `NPX-CN/26-27/0001`) that reduces what is owed.

**Collections**
- Record a payment from a customer: date, amount, method (UPI, cash, bank transfer, card, Razorpay), reference. Allocate it to one or more open invoices; any unallocated remainder stays as customer credit, usable on a later invoice.
- A Razorpay payment for an invoice's link records the payment and allocates it automatically.
- Every recorded payment appears in Finance Tracker as a deposit linked to the customer and the payment. It cannot be edited there, only from the payment.
- Invoices and payments never change tenant access (decided by Anu 2026-12-17). A paid invoice does not reactivate a suspended tenant, and an overdue one does not suspend; Anu activates or suspends by hand on the tenant. Razorpay plan self-checkout keeps its current auto-activation.
- "Send reminder" emails a customer their overdue invoices. One automatic reminder goes 3 days after the due date.

**Finance Tracker**
- New entry type "Capital" for partner contributions and withdrawals, kept out of income and profit.
- Manual deposits still work (for income with no customer, e.g. interest) but need a customer if the category is a customer payment.

**Reports** (new Billing → Reports page, filters: month range, financial year, customer, revenue line)
- Dues: amount owed per customer, split 0–30 / 31–60 / 61–90 / 90+ days overdue.
- Collections: money received per month, per customer, per revenue line.
- Profit: income (invoiced, by revenue line) minus approved expenses per month and per financial year; capital shown apart.
- GST threshold: this financial year's invoiced turnover against ₹20,00,000, with a warning at ₹15,00,000.
- CA exports (CSV, for a chosen financial year or months): sales register (invoices and credit notes), receipts register, expense register.

**Tenant detail page**
- Overview gets a "Billing" card: linked customer, recurring amount and cycle, next invoice date, amount owed (overdue in red), last payment date and amount.
- Billing tab shows the tenant's recurring charge (editable), its invoices and payments, with "New invoice", "Record payment" and "Send reminder". Subscription actions (pause/resume/cancel) show only when a Razorpay subscription exists.

- Until Napnix's legal name, address, state, PAN, bank account and UPI ID are saved in billing settings, issuing an invoice is refused with a link to the settings page.

**Old data**
- Existing tenants get customers automatically.
- A one-time "Link old deposits" screen lists customer-payment deposits with no customer, suggests a customer by name, and on Anu's confirmation turns each into a recorded payment (no invoice). Grant / Investment deposits become Capital.
- The two old `pending` rows in `payments` (Verma Industries, ₹999 each) were paid by UPI (Anu, 2026-12-17). They are marked settled in the Razorpay log. The money itself is counted once, through the matching Verma Industries deposits when those are linked, so no new payment is created for them.

## Out of scope
- Customer login/portal.
- Refunds of money out (record as an expense in Finance Tracker, category Refund, linked to the customer).
- Currencies other than INR.
- GST return filing itself and e-invoicing/IRN (Napnix is below the e-invoice limit).
- TDS deducted by customers (recorded as a short payment in the payment's notes for now).
- Backdated invoices for months already paid.
- Changing tenant plan limits from billing (stays in plan management).

## Acceptance criteria
1. Given a tenant exists, when the billing migration runs or a new tenant is provisioned, then exactly one customer is linked to it.
2. Given the deposit, payment or invoice form, when Anu picks the customer, then it is a searchable dropdown of customers and free text is not accepted.
3. Given a recurring charge with next invoice date today (IST), when the daily billing job runs, then one draft invoice is created with that charge's amount and period, and the next invoice date moves one cycle ahead; running the job again the same day creates nothing.
4. Given a tenant with plan Starter and a custom recurring amount ₹7,000, when its draft is issued and sent, then the PDF, the email and the Razorpay link all show ₹7,000.
5. Given two invoices issued in FY 2026-27, then they are numbered `NPX/26-27/0001` and `NPX/26-27/0002`; the first invoice dated on or after 1 Apr 2027 IST gets `NPX/27-28/0001`.
6. Given a draft, when it is edited or deleted, then no number is used up. Given an issued invoice, when its lines or amounts are edited, then the change is refused.
7. Given billing settings have no GSTIN, when an invoice is issued, then it is titled "Invoice" and has no tax lines. Given a GSTIN is saved and the customer's state differs from Napnix's, then new invoices show IGST; same state, CGST+SGST.
8. Given an issued invoice of ₹3,000, when a ₹1,000 UPI payment is recorded against it, then the invoice shows partially paid with ₹2,000 owed, and Finance Tracker shows a ₹1,000 deposit linked to the customer.
9. Given a payment of ₹5,000 allocated to a ₹3,000 invoice, then the invoice is paid and the customer shows ₹2,000 credit, which can be allocated to a later invoice.
10. Given an invoice's Razorpay link is paid, when the webhook arrives (once or several times), then exactly one payment is recorded and allocated to that invoice.
11. Given an issued invoice with no payments, when Anu voids it, then its status is void, its number stays used, and it drops out of dues. Given it has a payment, then void is refused and a credit note is offered.
12. Given a credit note of ₹500 against a ₹3,000 invoice, then the invoice owes ₹2,500 and the sales register shows the credit note as a negative line.
13. Given a deposit created from a payment, when Anu tries to edit or delete it in Finance Tracker, then it is refused with a link to the payment.
14. Given capital entries, then Net and Profit exclude them and Reports show them as a separate line.
15. Given overdue invoices, when the Dues report is opened, then each customer's owed amount is split into the four age buckets and the totals equal the sum of open invoice balances.
16. Given FY 2026-27 is chosen, when Anu exports the sales register, then the CSV has one row per issued invoice and credit note in that FY, with number, date, customer, GSTIN, taxable amount, tax amounts and total.
17. Given invoiced turnover this FY passes ₹15,00,000, then the Reports page and admin dashboard show the GST registration warning.
18. Given a tenant detail page, then Overview shows the Billing card values and they match the Billing tab.
19. Given an invoice 3 days past due with money owed, when the daily job runs, then one reminder email is sent and logged; it is not sent again by the job.
20. Given the "Link old deposits" screen, when Anu confirms a suggested customer, then the deposit becomes a recorded payment for that customer and leaves the list.
21. Given a suspended tenant with an unpaid invoice, when that invoice is fully paid (manual or Razorpay link), then the tenant stays suspended and its process is not started.

## Edge cases
- Empty, missing or very long input: invoice with no lines, zero or negative amounts, payment allocated beyond what is owed → refused with a field error. Descriptions capped at 500 characters.
- No permission, or another tenant's data: all billing routes are admin-only (existing `auth` + `isAdmin`). Tenants never see Napnix billing.
- Dates and times: all billing dates and "today" use IST (`utils/businessClock`), since the server runs in America/New_York. Financial year runs 1 Apr–31 Mar IST. A charge dated the 31st bills on the last day of shorter months.
- External service down or slow: Razorpay down → the invoice is still issued and emailed with bank/UPI details; the link can be added later with "Retry link". Email down → invoice stays issued with "send failed", and "Resend" retries.
- Same action twice, or two users at once: two issues at the same moment never get the same number. A double-clicked "Record payment" records one payment. Duplicate Razorpay webhooks record one payment. The daily job running twice creates no duplicate drafts or reminders.
- Tenant deleted: its customer, invoices and payments stay; the customer loses the tenant link.
- Customer billing details changed after an invoice is issued: the issued invoice keeps the details it was issued with.
- Plan price changed: existing recurring charges keep their amount; only new tenants pick up the new price.

## Open questions
None.
