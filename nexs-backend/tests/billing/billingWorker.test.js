const test = require('node:test');
const assert = require('node:assert');
const { skip, getDb, closeDb, resetBilling } = require('./helpers/db');
const { saveSettings } = require('../../services/billing/settings');
const inv = require('../../services/billing/invoices');
const { runOnce } = require('../../workers/billingWorker');

test.after(closeDb);

const SELLER = { legal_name: 'Napnix Pvt Ltd', address: '1 Mall Road', state: 'Punjab', state_code: '03', upi_id: 'napnix@upi', pan: 'AAAPN1234C', bank_details: 'HDFC 0001' };
const TODAY = '2026-12-17';

async function setup({ autoReminder = true } = {}) {
    const db = await getDb();
    await resetBilling(db);
    await saveSettings(db, { ...SELLER, auto_reminder: autoReminder });
    const [r] = await db.query('INSERT INTO clients (name, email, state_code) VALUES (?,?,?)', ['Asha', 'asha@x.in', '03']);
    const sent = [];
    // fake delivery stamps reminder_sent_at like the real one does after a successful send
    const delivery = { sendReminder: async (_deps, clientId) => {
        sent.push(clientId);
        await db.query("UPDATE invoices SET reminder_sent_at=NOW() WHERE client_id=? AND status IN ('issued','partially_paid')", [clientId]);
        return { sent: true, invoices: 1 };
    } };
    return { db, clientId: r.insertId, sent, deps: { pool: db, today: () => TODAY, delivery } };
}

const charge = async (db, clientId, { next = TODAY, active = 1, cycle = 'monthly' } = {}) => (await db.query(
    `INSERT INTO recurring_charges (client_id, description, revenue_line, amount, cycle, timing, anchor_day, next_invoice_date, active)
     VALUES (?, 'CRM Growth', 'crm_subscription', 2500, ?, 'advance', 17, ?, ?)`, [clientId, cycle, next, active]))[0].insertId;

async function issued(db, clientId, dueDate, { pay = false } = {}) {
    const id = await inv.createDraft(db, { clientId, invoiceDate: '2026-12-01', dueDate,
        lines: [{ description: 'CRM', revenueLine: 'crm_subscription', quantity: 1, rate: 1000 }] }, 1);
    await inv.issue(db, id, 1);
    if (pay) await db.query("UPDATE invoices SET status='paid', balance=0, amount_paid=total WHERE id=?", [id]);
    return id;
}

test('AC3: due charge gives one draft, advances the date, second run gives none', { skip }, async () => {
    const { db, clientId, deps } = await setup();
    const cid = await charge(db, clientId);
    assert.deepStrictEqual(await runOnce(deps), { drafts: 1, reminders: 0, failed: 0 });
    const [[d]] = await db.query('SELECT * FROM invoices WHERE recurring_charge_id=?', [cid]);
    const g = await inv.getInvoice(db, d.id);
    assert.deepStrictEqual([g.status, g.period_start, g.period_end], ['draft', '2026-12-17', '2027-01-16']);
    const [[c]] = await db.query("SELECT DATE_FORMAT(next_invoice_date,'%Y-%m-%d') n FROM recurring_charges WHERE id=?", [cid]);
    assert.strictEqual(c.n, '2027-01-17');
    assert.deepStrictEqual(await runOnce(deps), { drafts: 0, reminders: 0, failed: 0 });
});

test('draft period follows the charge anchor, not the clamped date', { skip }, async () => {
    const { db, clientId, deps } = await setup();
    const [c] = await db.query(
        `INSERT INTO recurring_charges (client_id, description, revenue_line, amount, cycle, timing, anchor_day, next_invoice_date, active)
         VALUES (?, 'Ads', 'ads_management', 2500, 'monthly', 'arrears', 31, '2026-11-30', 1)`, [clientId]);
    await runOnce(deps);
    const [[d]] = await db.query('SELECT id FROM invoices WHERE recurring_charge_id=?', [c.insertId]);
    const g = await inv.getInvoice(db, d.id);
    assert.deepStrictEqual([g.period_start, g.period_end], ['2026-10-31', '2026-11-29']);
});

test('inactive and future charges make no draft', { skip }, async () => {
    const { db, clientId, deps } = await setup();
    await charge(db, clientId, { active: 0 });
    await charge(db, clientId, { next: '2026-12-18' });
    assert.strictEqual((await runOnce(deps)).drafts, 0);
});

test('already-drafted period: no draft but the date still advances', { skip }, async () => {
    const { db, clientId, deps } = await setup();
    const cid = await charge(db, clientId);
    await runOnce(deps);
    await db.query("UPDATE recurring_charges SET next_invoice_date=? WHERE id=?", [TODAY, cid]);
    assert.strictEqual((await runOnce(deps)).drafts, 0);
    const [[c]] = await db.query("SELECT DATE_FORMAT(next_invoice_date,'%Y-%m-%d') n FROM recurring_charges WHERE id=?", [cid]);
    assert.strictEqual(c.n, '2027-01-17');
});

test('charge several cycles behind drafts one period per run', { skip }, async () => {
    const { db, clientId, deps } = await setup();
    const cid = await charge(db, clientId, { next: '2026-10-17' });
    assert.strictEqual((await runOnce(deps)).drafts, 1);
    const [[c]] = await db.query("SELECT DATE_FORMAT(next_invoice_date,'%Y-%m-%d') n FROM recurring_charges WHERE id=?", [cid]);
    assert.strictEqual(c.n, '2026-11-17');
});

test('one failing charge is logged and does not stop the others', { skip }, async (t) => {
    const { db, clientId, deps } = await setup();
    const errs = t.mock.method(console, 'error', () => {});
    await db.query('SET FOREIGN_KEY_CHECKS=0');
    await charge(db, 99999); // client missing -> createDraft throws
    await db.query('SET FOREIGN_KEY_CHECKS=1');
    const ok = await charge(db, clientId);
    const r = await runOnce(deps);
    assert.deepStrictEqual([r.drafts, r.failed], [1, 1]);
    assert.ok(errs.mock.callCount() >= 1);
    const [[n]] = await db.query('SELECT COUNT(*) n FROM invoices WHERE recurring_charge_id=?', [ok]);
    assert.strictEqual(n.n, 1);
});

test('AC19: overdue 3 days gets one reminder, second run none, paid none', { skip }, async () => {
    const { db, clientId, deps, sent } = await setup();
    const id = await issued(db, clientId, '2026-12-14');
    await issued(db, clientId, '2026-12-14', { pay: true });
    assert.deepStrictEqual(await runOnce(deps), { drafts: 0, reminders: 1, failed: 0 });
    assert.deepStrictEqual(sent, [clientId]);
    const [[i]] = await db.query('SELECT reminder_sent_at FROM invoices WHERE id=?', [id]);
    assert.ok(i.reminder_sent_at);
    assert.strictEqual((await runOnce(deps)).reminders, 0);
});

test('not yet 3 days late, paid only, or auto_reminder off: no reminder', { skip }, async () => {
    const a = await setup();
    await issued(a.db, a.clientId, '2026-12-15');
    await issued(a.db, a.clientId, '2026-12-01', { pay: true });
    assert.strictEqual((await runOnce(a.deps)).reminders, 0);
    const b = await setup({ autoReminder: false });
    await issued(b.db, b.clientId, '2026-12-01');
    assert.strictEqual((await runOnce(b.deps)).reminders, 0);
    assert.deepStrictEqual(b.sent, []);
});

test('reminder failures are counted as failed; no email is skipped, not failed', { skip }, async (t) => {
    const { db, clientId, deps } = await setup();
    t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'warn', () => {});
    await issued(db, clientId, '2026-12-01');
    // no email would fail every retry for ever, so it must not block the day's run
    deps.delivery = { sendReminder: async () => ({ sent: false, invoices: 1, error: 'Customer has no email' }) };
    assert.deepStrictEqual(await runOnce(deps), { drafts: 0, reminders: 0, failed: 0 });
    deps.delivery = { sendReminder: async () => ({ sent: false, invoices: 1, error: 'Send failed: smtp down' }) };
    assert.deepStrictEqual(await runOnce(deps), { drafts: 0, reminders: 0, failed: 1 });
    deps.delivery = { sendReminder: async () => { throw new Error('boom'); } };
    assert.strictEqual((await runOnce(deps)).failed, 1);
});

test('charge and payment lock client first: no deadlock with the gateway order', { skip }, async () => {
    const { db, clientId, deps } = await setup();
    const cid = await charge(db, clientId);
    const gw = await db.getConnection();
    await gw.beginTransaction();
    await gw.query('SELECT id FROM clients WHERE id=? FOR UPDATE', [clientId]);
    const run = runOnce(deps); // must wait on the client lock, not hold the charge lock
    await new Promise((r) => setTimeout(r, 300));
    await gw.query('SELECT id FROM recurring_charges WHERE id=? FOR UPDATE', [cid]);
    await gw.commit();
    gw.release();
    assert.strictEqual((await run).failed, 0);
});
