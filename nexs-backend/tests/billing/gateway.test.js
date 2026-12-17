const test = require('node:test');
const assert = require('node:assert');
const { skip, getDb, closeDb, resetBilling } = require('./helpers/db');
const { saveSettings } = require('../../services/billing/settings');
const inv = require('../../services/billing/invoices');
const { handleRazorpayPayment } = require('../../services/billing/gateway');

test.after(closeDb);

const SELLER = { legal_name: 'Napnix Pvt Ltd', address: '1 Mall Road, Ludhiana', state: 'Punjab', state_code: '03', pan: 'AAAPN1234C', bank_details: 'HDFC 0001', upi_id: 'napnix@upi' };
// 2026-12-12 20:00 UTC is already 2026-12-13 in IST.
const CREATED = Date.UTC(2026, 11, 12, 20, 0, 0) / 1000;

async function setup(status = 'active') {
    const db = await getDb();
    const { planId } = await resetBilling(db);
    await saveSettings(db, SELLER);
    const [t] = await db.query('INSERT INTO tenants (name, slug, email, plan_id, status) VALUES (?,?,?,?,?)',
        ['Asha Traders', 'asha', 'asha@x.in', planId, status]);
    const [c] = await db.query('INSERT INTO clients (name, company, email, tenant_id) VALUES (?,?,?,?)',
        ['Asha', 'Asha Traders', 'asha@x.in', t.insertId]);
    return { db, planId, tenantId: t.insertId, clientId: c.insertId };
}
async function issued(db, clientId, rate = 3000) {
    const id = await inv.createDraft(db, {
        clientId, invoiceDate: '2026-12-10', dueDate: '2026-12-17',
        lines: [{ description: 'Service', revenueLine: 'crm_subscription', quantity: 1, rate }],
    }, 1);
    await inv.issue(db, id, 1);
    return id;
}
const payment = (o = {}) => ({ id: 'pay_A1', amount: 300000, created_at: CREATED, method: 'upi', ...o });
const count = async (db, sql, args = []) => Number((await db.query(sql, args))[0][0].n);

test('AC10: link paid twice then captured gives one receipt', { skip }, async () => {
    const { db, clientId, tenantId } = await setup();
    const id = await issued(db, clientId);
    const notes = { invoice_id: String(id), client_id: String(clientId), tenant_id: String(tenantId), source: 'billing_invoice' };
    const first = await handleRazorpayPayment(db, { payment: payment(), notes });
    const again = await handleRazorpayPayment(db, { payment: payment(), notes });
    const captured = await handleRazorpayPayment(db, { payment: payment(), notes });
    assert.deepStrictEqual(again, first);
    assert.deepStrictEqual(captured, first);
    assert.strictEqual(first.invoiceId, id);
    assert.strictEqual(await count(db, 'SELECT COUNT(*) AS n FROM receipts'), 1);
    assert.strictEqual(await count(db, 'SELECT COUNT(*) AS n FROM invoices'), 1);
    const [[r]] = await db.query('SELECT * FROM receipts WHERE id=?', [first.receiptId]);
    assert.deepStrictEqual([r.method, r.razorpay_payment_id, Number(r.amount), r.client_id], ['razorpay', 'pay_A1', 3000, clientId]);
    const i = await inv.getInvoice(db, id);
    assert.deepStrictEqual([i.status, i.balance], ['paid', 0]);
});

test('concurrent duplicate deliveries give one receipt', { skip }, async () => {
    const { db, tenantId } = await setup();
    const notes = { tenant_id: String(tenantId) };
    const out = await Promise.all([1, 2, 3].map(() => handleRazorpayPayment(db, { payment: payment({ id: 'pay_C1' }), notes })));
    assert.ok(out.every((o) => o.receiptId === out[0].receiptId));
    assert.strictEqual(await count(db, 'SELECT COUNT(*) AS n FROM receipts'), 1);
    assert.strictEqual(await count(db, 'SELECT COUNT(*) AS n FROM invoices'), 1);
});

test('receipt date is the IST date of the payment', { skip }, async () => {
    const { db, clientId } = await setup();
    const id = await issued(db, clientId);
    const r = await handleRazorpayPayment(db, { payment: payment(), notes: { invoice_id: id } });
    const [[row]] = await db.query("SELECT DATE_FORMAT(received_on, '%Y-%m-%d') AS d FROM receipts WHERE id=?", [r.receiptId]);
    assert.strictEqual(row.d, '2026-12-13');
});

test('overpaying an invoice leaves the rest as credit', { skip }, async () => {
    const { db, clientId } = await setup();
    const id = await issued(db, clientId, 2000);
    const r = await handleRazorpayPayment(db, { payment: payment(), notes: { invoice_id: id } });
    const [[a]] = await db.query('SELECT invoice_id, amount FROM receipt_allocations WHERE receipt_id=?', [r.receiptId]);
    assert.deepStrictEqual([a.invoice_id, Number(a.amount)], [id, 2000]);
    assert.strictEqual((await inv.getInvoice(db, id)).status, 'paid');
});

test('non-invoice self-checkout: one issued invoice + receipt, charge moves one cycle', { skip }, async () => {
    const { db, tenantId, clientId, planId } = await setup();
    await db.query(`INSERT INTO recurring_charges (client_id, tenant_id, description, revenue_line, amount, cycle, anchor_day, next_invoice_date, active)
        VALUES (?,?, 'CRM', 'crm_subscription', 3000, 'monthly', 31, '2027-01-31', 1)`, [clientId, tenantId]);
    const notes = { tenant_id: String(tenantId), plan_id: String(planId), billing_cycle: 'monthly' };
    const r = await handleRazorpayPayment(db, { payment: payment({ id: 'pay_S1' }), notes });
    const i = await inv.getInvoice(db, r.invoiceId);
    assert.deepStrictEqual([i.status, i.client_id, i.tenant_id, i.total, i.balance, i.invoice_date],
        ['paid', clientId, tenantId, 3000, 0, '2026-12-13']);
    assert.ok(i.number);
    assert.strictEqual(i.lines[0].revenue_line, 'crm_subscription');
    assert.match(i.lines[0].description, /Billing Test/);
    const [[c]] = await db.query("SELECT DATE_FORMAT(next_invoice_date, '%Y-%m-%d') AS d FROM recurring_charges");
    assert.strictEqual(c.d, '2027-02-28');
    // replay: no second invoice and no second advance
    assert.deepStrictEqual(await handleRazorpayPayment(db, { payment: payment({ id: 'pay_S1' }), notes }), r);
    assert.strictEqual(await count(db, 'SELECT COUNT(*) AS n FROM invoices'), 1);
    const [[c2]] = await db.query("SELECT DATE_FORMAT(next_invoice_date, '%Y-%m-%d') AS d FROM recurring_charges");
    assert.strictEqual(c2.d, '2027-02-28');
});

test('self-checkout for a tenant with no client creates the customer', { skip }, async () => {
    const { db, planId } = await setup();
    const [t] = await db.query('INSERT INTO tenants (name, slug, email, plan_id, status) VALUES (?,?,?,?,?)',
        ['Bina', 'bina', 'bina@x.in', planId, 'trial']);
    const r = await handleRazorpayPayment(db, { payment: payment({ id: 'pay_N1' }), notes: { tenant_id: t.insertId } });
    const [[c]] = await db.query('SELECT id FROM clients WHERE tenant_id=?', [t.insertId]);
    assert.strictEqual((await inv.getInvoice(db, r.invoiceId)).client_id, c.id);
});

test('fee 16500 incl. tax 3000 paise gives one ₹165.00 fee expense; replay keeps one', { skip }, async () => {
    const { db, clientId } = await setup();
    const id = await issued(db, clientId);
    const p = payment({ id: 'pay_F1', fee: 16500, tax: 3000 });
    const r = await handleRazorpayPayment(db, { payment: p, notes: { invoice_id: id } });
    await handleRazorpayPayment(db, { payment: p, notes: { invoice_id: id } });
    const [fees] = await db.query(
        "SELECT * FROM expenses WHERE type='expense' AND source_type='receipt' AND source_id=?", [r.receiptId]);
    assert.strictEqual(fees.length, 1);
    assert.deepStrictEqual([Number(fees[0].amount), fees[0].category, fees[0].vendor, fees[0].account],
        [165, 'Banking & Finance', 'Razorpay', 'bank']);
});

test('AC21: suspended tenant invoice paid by link keeps status', { skip }, async () => {
    const { db, clientId, tenantId } = await setup('suspended');
    const id = await issued(db, clientId);
    await handleRazorpayPayment(db, { payment: payment(), notes: { invoice_id: id, tenant_id: tenantId } });
    const [[t]] = await db.query('SELECT status FROM tenants WHERE id=?', [tenantId]);
    assert.strictEqual(t.status, 'suspended');
});

// Silence and capture the gateway's logs for the null cases.
async function quiet(fn) {
    const logs = []; const { warn, error } = console;
    console.warn = console.error = (m) => logs.push(m);
    try { await fn(); } finally { Object.assign(console, { warn, error }); }
    return logs;
}

test('amount 0 or missing gives null with no receipt or invoice', { skip }, async () => {
    const { db, tenantId, clientId } = await setup();
    const id = await issued(db, clientId);
    const logs = await quiet(async () => {
        assert.strictEqual(await handleRazorpayPayment(db, { payment: payment({ id: 'pay_Z1', amount: 0 }), notes: { tenant_id: tenantId } }), null);
        assert.strictEqual(await handleRazorpayPayment(db, { payment: payment({ id: 'pay_Z2', amount: undefined }), notes: { tenant_id: tenantId } }), null);
        assert.strictEqual(await handleRazorpayPayment(db, { payment: payment({ id: 'pay_Z3', amount: 0 }), notes: { invoice_id: id } }), null);
    });
    assert.strictEqual(logs.length, 3);
    assert.ok(logs.every((l) => /pay_Z\d not posted/.test(l)));
    assert.strictEqual(await count(db, 'SELECT COUNT(*) AS n FROM receipts'), 0);
    assert.strictEqual(await count(db, 'SELECT COUNT(*) AS n FROM invoices'), 1);
});

test('no invoice_id and no tenant_id gives null; unknown tenant or invoice gives null', { skip }, async () => {
    const { db } = await setup();
    const logs = await quiet(async () => {
    assert.strictEqual(await handleRazorpayPayment(db, { payment: payment(), notes: {} }), null);
    assert.strictEqual(await handleRazorpayPayment(db, { payment: payment(), notes: { tenant_id: 9999 } }), null);
    assert.strictEqual(await handleRazorpayPayment(db, { payment: payment(), notes: { invoice_id: 9999 } }), null);
    });
    assert.strictEqual(logs.length, 2);
    assert.strictEqual(await count(db, 'SELECT COUNT(*) AS n FROM receipts'), 0);
});
