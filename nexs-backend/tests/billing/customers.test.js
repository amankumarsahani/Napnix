const test = require('node:test');
const assert = require('node:assert');
const { skip, getDb, closeDb, resetBilling } = require('./helpers/db');
const { ensureForTenant, suggestForText, creditOf, statement } = require('../../services/billing/customers');
const backfill = require('../../database/migrations/076_billing_backfill');
const { today } = require('../../utils/businessClock');
const { addCycle } = require('../../services/billing/money');

test.after(closeDb);

const CLIENTS = [
    { id: 1, name: 'Verma Advertising' }, { id: 2, name: 'Verma Industries' }, { id: 3, name: 'Devbhoomi' },
];

test('suggestForText ranks Verma Advertising first', () => {
    const s = suggestForText('Verma Advertisement', CLIENTS);
    assert.strictEqual(s[0].name, 'Verma Advertising');
    assert.ok(s.length <= 3 && s[0].score > 0 && s[0].score <= 1);
});
test('suggestForText matches a joined handle', () => {
    assert.strictEqual(suggestForText('devbhoomiarchitects', CLIENTS)[0].name, 'Devbhoomi');
});

async function seedTenants(db, planId) {
    for (const [slug, status] of [['a', 'active'], ['b', 'active'], ['c', 'trial']]) {
        await db.query(`INSERT INTO tenants (name, slug, email, plan_id, status) VALUES (?,?,?,?,?)`,
            [`Tenant ${slug}`, slug, `${slug}@x.in`, planId, status]);
    }
}

test('ensureForTenant twice gives one client with tenant_id', { skip }, async () => {
    const db = await getDb(); const { planId } = await resetBilling(db);
    await seedTenants(db, planId);
    const [[t]] = await db.query("SELECT * FROM tenants WHERE slug='a'");
    const id1 = await ensureForTenant(db, t), id2 = await ensureForTenant(db, t);
    assert.strictEqual(id1, id2);
    const [rows] = await db.query('SELECT * FROM clients WHERE tenant_id=?', [t.id]);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].email, 'a@x.in');
});

test('076 backfills clients and inactive advance charges, twice safely', { skip }, async () => {
    const db = await getDb(); const { planId } = await resetBilling(db);
    await seedTenants(db, planId);
    await backfill(db); await backfill(db);
    const [[{ n }]] = await db.query('SELECT COUNT(*) n FROM clients WHERE tenant_id IS NOT NULL');
    assert.strictEqual(n, 3);
    const [ch] = await db.query('SELECT * FROM recurring_charges');
    assert.strictEqual(ch.length, 2);
    const first = addCycle(today().slice(0, 8) + '01', 'monthly', 1);
    for (const c of ch) {
        assert.strictEqual(c.active, 0);
        assert.strictEqual(c.timing, 'advance');
        assert.strictEqual(c.anchor_day, 1);
        assert.strictEqual(c.revenue_line, 'crm_subscription');
        assert.strictEqual(c.description, 'Billing Test subscription');
        assert.strictEqual(Number(c.amount), 1000);
        assert.strictEqual(c.next_invoice_date.toISOString ? c.next_invoice_date.toLocaleDateString('en-CA') : String(c.next_invoice_date), first);
    }
});

test('076 turns Grant / Investment deposits into capital and settles the Verma payments', { skip }, async () => {
    const db = await getDb(); const { planId } = await resetBilling(db);
    await seedTenants(db, planId);
    await db.query("INSERT INTO expenses (date, amount, category, type) VALUES ('2026-06-01', 5000, 'Grant / Investment', 'deposit'), ('2026-06-01', 7, 'Sales', 'deposit')");
    const [[t]] = await db.query("SELECT id FROM tenants WHERE slug='a'");
    await db.query(`INSERT INTO payments (tenant_id, amount, status, invoice_number) VALUES (?,100,'pending','INV-T61-202606-841238'), (?,100,'pending','OTHER')`, [t.id, t.id]);
    await backfill(db);
    const [e] = await db.query("SELECT type, category FROM expenses ORDER BY id");
    assert.deepStrictEqual(e.map(r => `${r.type}/${r.category}`), ['capital/Capital In', 'deposit/Sales']);
    const [p] = await db.query('SELECT status, payment_method, notes FROM payments ORDER BY id');
    assert.deepStrictEqual([p[0].status, p[0].payment_method, p[1].status], ['success', 'upi', 'pending']);
    assert.match(p[0].notes, /Paid by UPI/);
});

test('deleting a tenant keeps the client with tenant_id NULL', { skip }, async () => {
    const db = await getDb(); const { planId } = await resetBilling(db);
    await seedTenants(db, planId);
    await backfill(db);
    await db.query("DELETE FROM recurring_charges");
    await db.query("DELETE FROM tenants WHERE slug='c'");
    const [[{ n }]] = await db.query('SELECT COUNT(*) n FROM clients WHERE tenant_id IS NULL');
    assert.strictEqual(n, 1);
});

test('creditOf ignores legacy and voided receipts, subtracts allocations; statement returns it', { skip }, async () => {
    const db = await getDb(); const { planId } = await resetBilling(db);
    await seedTenants(db, planId);
    await backfill(db);
    const [[c]] = await db.query('SELECT id FROM clients LIMIT 1');
    await db.query(`INSERT INTO invoices (client_id, status, invoice_date, total, balance) VALUES (?, 'issued', '2026-12-01', 300, 300)`, [c.id]);
    const [[inv]] = await db.query('SELECT id FROM invoices LIMIT 1');
    await db.query(`INSERT INTO receipts (client_id, received_on, amount, is_legacy, voided_at) VALUES
        (?, '2026-12-02', 1000, 0, NULL), (?, '2026-12-02', 400, 1, NULL), (?, '2026-12-02', 50, 0, NOW())`, [c.id, c.id, c.id]);
    const [[r]] = await db.query('SELECT id FROM receipts WHERE amount=1000');
    await db.query('INSERT INTO receipt_allocations (receipt_id, invoice_id, amount) VALUES (?,?,300)', [r.id, inv.id]);
    assert.strictEqual(await creditOf(db, c.id), 700);
    const s = await statement(db, c.id);
    assert.strictEqual(s.credit, 700);
    assert.strictEqual(s.invoices.length, 1);
    assert.strictEqual(s.receipts.length, 3);
    assert.strictEqual(await statement(db, 999999), null);
});
