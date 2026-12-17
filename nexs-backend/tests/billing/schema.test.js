const test = require('node:test');
const assert = require('node:assert');
const { skip, getDb, closeDb } = require('./helpers/db');

test.after(closeDb);

test('billing tables exist', { skip }, async () => {
    const db = await getDb();
    const [t] = await db.query('SHOW TABLES');
    const names = t.map(r => Object.values(r)[0]);
    for (const n of ['recurring_charges', 'billing_series', 'invoices', 'invoice_items',
        'credit_notes', 'receipts', 'receipt_allocations']) assert.ok(names.includes(n), n);

    const [c] = await db.query('SHOW COLUMNS FROM clients');
    const cols = c.map(r => r.Field);
    for (const n of ['tenant_id', 'billing_name', 'billing_address', 'state', 'state_code', 'gstin']) assert.ok(cols.includes(n), n);

    const [[type]] = await db.query("SHOW COLUMNS FROM expenses LIKE 'type'");
    assert.match(type.Type, /'capital'/);
});

test('resetBilling seeds settings and a plan; expenses source key is unique', { skip }, async () => {
    const { resetBilling } = require('./helpers/db');
    const db = await getDb();
    const { planId } = await resetBilling(db);
    assert.ok(planId);
    const [[s]] = await db.query("SELECT setting_value v FROM settings WHERE setting_key='billing_invoice_prefix'");
    assert.strictEqual(s.v, 'NPX');
    const ins = () => db.query("INSERT INTO expenses (date, amount, type, source_type, source_id) VALUES ('2026-01-01', 1, 'deposit', 'receipt', 1)");
    await ins();
    await assert.rejects(ins, { code: 'ER_DUP_ENTRY' });
    await resetBilling(db);
});
