// /api/billing HTTP surface: routes mounted on a bare express app, auth faked through require.cache.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const express = require('express');
const { skip, getDb, closeDb, resetBilling } = require('./helpers/db');

const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, '../..', rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
// The controller's pool delegates to the test DB when a DB test set one, else fails like a down DB.
const holder = { pool: null };
const noDb = () => { throw new Error('no test DB in this test'); };
stub('config/database', { pool: {
    query: (...a) => (holder.pool ? holder.pool.query(...a) : noDb()),
    getConnection: () => (holder.pool ? holder.pool.getConnection() : noDb()),
} });
const realAuth = require('../../middleware/auth');
stub('middleware/auth', {
    ...realAuth,
    auth: (req, res, next) => {
        if (!req.headers.authorization) return res.status(401).json({ error: 'Access denied. No token provided.' });
        req.user = { id: 1, role: req.headers['x-test-role'] || 'admin' };
        next();
    },
});

let base, server;
test.before(async () => {
    const app = express();
    app.use(express.json());
    const quiet = console.log, warn = console.warn;
    console.log = console.warn = () => {}; // email/pdf services log on load
    try {
        app.use('/api/billing', require('../../routes/billing.routes'));
        app.use('/api/tenants', require('../../routes/tenant.routes'));
    } finally { console.log = quiet; console.warn = warn; }
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
    await new Promise((r) => server.close(r));
    await closeDb();
});

const call = async (method, url, { body, role, token = true } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = 'Bearer t';
    if (role) headers['x-test-role'] = role;
    const res = await fetch(base + url, { method, headers, body: body && JSON.stringify(body) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch (_) { /* csv/pdf */ }
    return { status: res.status, json, text, headers: res.headers };
};

test('no token gives 401, non-admin gives 403', async () => {
    assert.strictEqual((await call('GET', '/api/billing/invoices', { token: false })).status, 401);
    assert.strictEqual((await call('GET', '/api/billing/invoices', { role: 'user' })).status, 403);
});

test('rejects non-numeric amounts', async () => {
    for (const amount of ['1,000', '₹500', '', 'abc']) {
        const r = await call('POST', '/api/billing/receipts', {
            body: { client_id: 1, received_on: '2026-12-12', amount, method: 'upi' },
        });
        assert.strictEqual(r.status, 400, `amount ${JSON.stringify(amount)}`);
        assert.strictEqual(r.json.field, 'amount');
    }
});

test('rejects bad dates and ids before the DB', async () => {
    let r = await call('POST', '/api/billing/receipts', { body: { client_id: 1, received_on: '2026-02-30', amount: 100, method: 'upi' } });
    assert.deepStrictEqual([r.status, r.json.field], [400, 'received_on']);
    r = await call('POST', '/api/billing/invoices', { body: { client_id: 1, invoice_date: '2026-13-01', due_date: '2026-12-31', lines: [] } });
    assert.deepStrictEqual([r.status, r.json.field], [400, 'invoice_date']);
    r = await call('GET', '/api/billing/invoices/abc');
    assert.strictEqual(r.status, 400);
    r = await call('GET', '/api/billing/reports/collections?from=2026-13-01&to=2026-12-31');
    assert.deepStrictEqual([r.status, r.json.field], [400, 'from']);
    r = await call('POST', '/api/billing/charges', { body: { client_id: 1, description: 'x', amount: '1,000', next_invoice_date: '2027-01-01' } });
    assert.deepStrictEqual([r.status, r.json.field], [400, 'amount']);
    r = await call('POST', '/api/billing/charges', { body: { client_id: 1, description: 'x', amount: 100, cycle: 'weekly', next_invoice_date: '2027-01-01' } });
    assert.deepStrictEqual([r.status, r.json.field], [400, 'cycle']);
});

test('old tenant mark-paid and send-billing-invoice routes are gone', async () => {
    assert.strictEqual((await call('POST', '/api/tenants/1/mark-paid', { body: {} })).status, 404);
    assert.strictEqual((await call('POST', '/api/tenants/1/send-billing-invoice', { body: {} })).status, 404);
});

async function setupDb() {
    const db = await getDb();
    holder.pool = db;
    const { planId } = await resetBilling(db);
    await db.query("UPDATE settings SET setting_value=? WHERE setting_key='billing_legal_name'", ['Napnix']);
    await db.query("UPDATE settings SET setting_value=? WHERE setting_key='billing_address'", ['1 Mall Road']);
    await db.query("UPDATE settings SET setting_value=? WHERE setting_key='billing_state'", ['Punjab']);
    await db.query("UPDATE settings SET setting_value=? WHERE setting_key='billing_state_code'", ['03']);
    await db.query("UPDATE settings SET setting_value=? WHERE setting_key='billing_pan'", ['AAAPN1234C']);
    await db.query("UPDATE settings SET setting_value=? WHERE setting_key='billing_bank_details'", ['HDFC 0001']);
    await db.query("UPDATE settings SET setting_value=? WHERE setting_key='billing_upi_id'", ['napnix@upi']);
    return { db, planId };
}

test('AC20: linking a legacy deposit records a receipt and drops it from the list', { skip }, async () => {
    const { db } = await setupDb();
    const [c] = await db.query("INSERT INTO clients (name, company, email) VALUES ('Asha', 'Asha Traders', 'asha@x.in')");
    const [e] = await db.query(
        `INSERT INTO expenses (type, date, vendor, category, description, amount, account, payment_method, status)
         VALUES ('deposit', '2026-06-10', 'ASHA TRADERS UPI', 'Client Payment', 'June fee', 2500, 'upi', 'upi', 'approved')`);
    let r = await call('GET', '/api/billing/legacy-deposits');
    assert.strictEqual(r.status, 200);
    const row = r.json.find((x) => x.id === e.insertId);
    assert.ok(row);
    assert.deepStrictEqual([row.date, row.amount, row.payment_method], ['2026-06-10', 2500, 'upi']);
    assert.strictEqual(row.suggestions[0].client_id, c.insertId);

    r = await call('POST', `/api/billing/legacy-deposits/${e.insertId}/link`, { body: { client_id: c.insertId, revenue_line: 'web_services' } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.json.amount, r.json.received_on, r.json.method, r.json.is_legacy], [2500, '2026-06-10', 'upi', 1]);
    r = await call('GET', '/api/billing/legacy-deposits');
    assert.ok(!r.json.some((x) => x.id === e.insertId));
    r = await call('POST', `/api/billing/legacy-deposits/${e.insertId}/link`, { body: { client_id: c.insertId, revenue_line: 'web_services' } });
    assert.strictEqual(r.status, 409);
});

test('a deposit saved with a customer in the Finance Tracker is listed with that customer first, and links', { skip }, async () => {
    const { db } = await setupDb();
    const [a] = await db.query("INSERT INTO clients (name, company, email) VALUES ('Asha', 'Asha Traders', 'asha@x.in')");
    const [b] = await db.query("INSERT INTO clients (name, company, email) VALUES ('Bala', 'Bala Foods', 'bala@x.in')");
    const [e] = await db.query(
        `INSERT INTO expenses (type, date, vendor, category, description, amount, account, payment_method, status, client_id)
         VALUES ('deposit', '2026-07-01', 'ASHA TRADERS', 'Sales', 'July', 800, 'bank', 'upi', 'approved', ?)`, [b.insertId]);
    let r = await call('GET', '/api/billing/legacy-deposits');
    const row = r.json.find((x) => x.id === e.insertId);
    assert.ok(row, 'deposit with client_id must be listed');
    assert.strictEqual(row.client_id, b.insertId);
    assert.strictEqual(row.suggestions[0].client_id, b.insertId);
    assert.ok(row.suggestions.some((s) => s.client_id === a.insertId));
    assert.strictEqual(row.suggestions.filter((s) => s.client_id === b.insertId).length, 1);
    r = await call('POST', `/api/billing/legacy-deposits/${e.insertId}/link`, { body: { client_id: b.insertId } });
    assert.strictEqual(r.status, 200, r.text);
    r = await call('GET', '/api/billing/legacy-deposits');
    assert.ok(!r.json.some((x) => x.id === e.insertId));
});

test('AC18: tenant summary gives client, charge, dates, balance, overdue, last receipt', { skip }, async () => {
    const { db, planId } = await setupDb();
    const [t] = await db.query("INSERT INTO tenants (name, slug, email, plan_id, status) VALUES ('Asha', 'asha', 'a@x.in', ?, 'active')", [planId]);
    const [c] = await db.query("INSERT INTO clients (name, email, tenant_id) VALUES ('Asha', 'a@x.in', ?)", [t.insertId]);
    const clientId = c.insertId;
    let r = await call('POST', '/api/billing/charges', { body: {
        client_id: clientId, tenant_id: t.insertId, description: 'CRM Growth', revenue_line: 'crm_subscription',
        amount: '2500', cycle: 'monthly', next_invoice_date: '2027-01-05',
    } });
    assert.strictEqual(r.status, 201, r.text);
    assert.deepStrictEqual([r.json.timing, r.json.anchor_day, r.json.amount], ['advance', 5, 2500]);
    const chargeId = r.json.id;
    // a new date without anchor_day moves the anchor to the new day; an explicit anchor wins
    r = await call('PATCH', `/api/billing/charges/${chargeId}`, { body: { next_invoice_date: '2027-01-15' } });
    assert.deepStrictEqual([r.status, r.json.anchor_day], [200, 15], r.text);
    r = await call('PATCH', `/api/billing/charges/${chargeId}`, { body: { next_invoice_date: '2027-02-28', anchor_day: 31 } });
    assert.deepStrictEqual([r.status, r.json.anchor_day], [200, 31], r.text);
    r = await call('PATCH', `/api/billing/charges/${chargeId}`, { body: { description: 'CRM Growth' } });
    assert.deepStrictEqual([r.status, r.json.anchor_day], [200, 31], r.text);
    r = await call('PATCH', `/api/billing/charges/${chargeId}`, { body: { next_invoice_date: '2027-01-05' } });
    assert.deepStrictEqual([r.status, r.json.anchor_day], [200, 5], r.text);

    const mk = async (date, due) => {
        const d = await call('POST', '/api/billing/invoices', { body: { client_id: clientId, invoice_date: date, due_date: due,
            lines: [{ description: 'CRM', revenue_line: 'crm_subscription', quantity: 1, rate: 1000 }] } });
        assert.strictEqual(d.status, 201, d.text);
        const i = await call('POST', `/api/billing/invoices/${d.json.id}/issue`);
        assert.strictEqual(i.status, 200, i.text);
        return d.json.id;
    };
    const old = await mk('2026-11-01', '2026-11-08');
    await mk('2026-12-15', '2099-12-31');
    r = await call('POST', '/api/billing/receipts', { body: { client_id: clientId, received_on: '2026-12-01', amount: '400',
        method: 'upi', reference: 'UTR9', allocations: [{ invoice_id: old, amount: '400' }] } });
    assert.strictEqual(r.status, 201, r.text);

    r = await call('GET', `/api/billing/summary/tenant/${t.insertId}`);
    assert.strictEqual(r.status, 200, r.text);
    const s = r.json;
    assert.strictEqual(s.client.id, clientId);
    assert.strictEqual(s.charge.description, 'CRM Growth');
    assert.strictEqual(s.next_invoice_date, '2027-01-05');
    assert.strictEqual(s.balance, 1600);
    assert.strictEqual(s.overdue, true);
    assert.deepStrictEqual(s.last_receipt, { amount: 400, received_on: '2026-12-01' });
    assert.strictEqual(s.charge.active, true);

    // a paused charge shows as paused, with no next invoice date
    r = await call('PATCH', `/api/billing/charges/${chargeId}`, { body: { active: false } });
    assert.strictEqual(r.status, 200, r.text);
    r = await call('GET', `/api/billing/summary/tenant/${t.insertId}`);
    assert.deepStrictEqual([r.json.charge.active, r.json.next_invoice_date], [false, null]);

    r = await call('GET', '/api/billing/invoices?client_id=' + clientId);
    assert.deepStrictEqual([r.status, r.json.total], [200, 2]);
    assert.strictEqual(r.json.data.find((x) => x.id === old).overdue, true);
    assert.strictEqual((await call('GET', '/api/billing/summary/tenant/999999')).status, 404);
    r = await call('GET', '/api/billing/exports/sales.csv?fy=26-27');
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /attachment; filename="sales-26-27\.csv"/);

    // receipts list says how much of each receipt is still free to use as credit
    r = await call('POST', '/api/billing/receipts', { body: { client_id: clientId, received_on: '2026-12-02', amount: '500', method: 'upi', reference: 'UTR10' } });
    assert.strictEqual(r.status, 201, r.text);
    r = await call('GET', `/api/billing/receipts?client_id=${clientId}`);
    const byRef = Object.fromEntries(r.json.data.map((x) => [x.reference, x.unallocated]));
    assert.deepStrictEqual(byRef, { UTR9: 0, UTR10: 500 });
});
