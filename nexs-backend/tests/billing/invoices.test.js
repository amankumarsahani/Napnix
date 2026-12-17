const test = require('node:test');
const assert = require('node:assert');
const { skip, getDb, closeDb, resetBilling } = require('./helpers/db');
const { withTx } = require('../../services/billing/db');
const { loadSettings, saveSettings } = require('../../services/billing/settings');
const inv = require('../../services/billing/invoices');

test.after(closeDb);

const SELLER = { legal_name: 'Napnix Pvt Ltd', address: '1 Mall Road, Ludhiana', state: 'Punjab', state_code: '03', pan: 'AAAPN1234C', bank_details: 'HDFC 0001', upi_id: 'napnix@upi' };
const line = (o = {}) => ({ description: 'CRM subscription', revenueLine: 'crm_subscription', quantity: 1, rate: 3000, ...o });

async function setup({ settings = SELLER, stateCode = '03' } = {}) {
    const db = await getDb();
    await resetBilling(db);
    if (settings) await saveSettings(db, settings);
    const [r] = await db.query(
        'INSERT INTO clients (name, company, email, billing_address, state, state_code) VALUES (?,?,?,?,?,?)',
        ['Asha', 'Asha Traders', 'asha@x.in', '5 GT Road', 'Punjab', stateCode]);
    return { db, clientId: r.insertId };
}
const draft = (db, clientId, o = {}) => inv.createDraft(db, {
    clientId, invoiceDate: '2026-12-10', dueDate: '2026-12-17', lines: [line()], ...o,
}, 1);
const rejects = (p, status, field) => assert.rejects(p, (e) => {
    assert.strictEqual(e.status, status, e.message);
    if (field) assert.strictEqual(e.field, field);
    return true;
});

test('settings load without prefix, numbers parsed', { skip }, async () => {
    const { db } = await setup({ settings: null });
    const s = await loadSettings(db);
    assert.deepStrictEqual([s.invoice_prefix, s.default_due_days, s.default_tax_rate, s.auto_reminder, s.legal_name],
        ['NPX', 7, 18, true, '']);
    await saveSettings(db, { legal_name: 'X', auto_reminder: false, bogus: 'y' });
    const s2 = await loadSettings(db);
    assert.strictEqual(s2.legal_name, 'X');
    assert.strictEqual(s2.auto_reminder, false);
    assert.strictEqual(s2.bogus, undefined);
});

test('validation: no lines and a 501-char description are 400', { skip }, async () => {
    const { db, clientId } = await setup();
    await rejects(draft(db, clientId, { lines: [] }), 400, 'lines');
    await rejects(draft(db, clientId, { lines: [line({ description: 'x'.repeat(501) })] }), 400);
    await rejects(draft(db, clientId, { lines: [line({ rate: '1,000' })] }), 400);
});

test('AC6: deleting a draft leaves the series; issued invoice is frozen', { skip }, async () => {
    const { db, clientId } = await setup();
    const d = await draft(db, clientId);
    await inv.deleteDraft(db, d);
    const [series] = await db.query('SELECT * FROM billing_series');
    assert.strictEqual(series.length, 0);
    const id = await draft(db, clientId);
    const issued = await inv.issue(db, id, 1);
    assert.strictEqual(issued.number, 'NPX/26-27/0001');
    assert.strictEqual(issued.status, 'issued');
    await rejects(inv.updateDraft(db, id, { clientId, invoiceDate: '2026-12-10', dueDate: '2026-12-17', lines: [line()] }), 409);
    await rejects(inv.deleteDraft(db, id), 409);
    await rejects(inv.issue(db, id, 1), 409);
});

test('settings gate: issue with any required field empty is 409 with settings_url', { skip }, async () => {
    for (const k of ['legal_name', 'pan', 'bank_details', 'upi_id']) {
        const { db, clientId } = await setup({ settings: { ...SELLER, [k]: '' } });
        const id = await draft(db, clientId);
        await assert.rejects(inv.issue(db, id, 1), (e) => {
            assert.strictEqual(e.status, 409, k);
            assert.deepStrictEqual(e.extra, { settings_url: '/billing/settings' });
            return true;
        });
    }
});

test('AC7: no gstin is a plain invoice with zero tax', { skip }, async () => {
    const { db, clientId } = await setup();
    const i = await inv.issue(db, await draft(db, clientId), 1);
    assert.strictEqual(i.is_tax_invoice, 0);
    assert.deepStrictEqual([i.subtotal, i.cgst, i.sgst, i.igst, i.total, i.balance], [3000, 0, 0, 0, 3000, 3000]);
    assert.strictEqual(i.lines[0].tax_rate, 0);
});

test('AC7: gstin same state splits CGST/SGST, other state is IGST', { skip }, async () => {
    const { db, clientId } = await setup({ settings: { ...SELLER, gstin: '03ABCDE1234F1Z5' } });
    const same = await inv.issue(db, await draft(db, clientId), 1);
    assert.strictEqual(same.is_tax_invoice, 1);
    assert.deepStrictEqual([same.cgst, same.sgst, same.igst, same.total], [270, 270, 0, 3540]);
    await db.query("UPDATE clients SET state_code='07' WHERE id=?", [clientId]);
    const other = await inv.issue(db, await draft(db, clientId, { lines: [line({ taxRate: 12 })] }), 1);
    assert.deepStrictEqual([other.cgst, other.sgst, other.igst, other.total], [0, 0, 360, 3360]);
    assert.strictEqual(other.number, 'NPX/26-27/0002');
    await db.query('UPDATE clients SET state_code=NULL WHERE id=?', [clientId]);
    await rejects(inv.issue(db, await draft(db, clientId), 1), 400, 'state_code');
});

test('snapshot: client address change after issue leaves bill_to', { skip }, async () => {
    const { db, clientId } = await setup();
    const i = await inv.issue(db, await draft(db, clientId), 1);
    await db.query("UPDATE clients SET billing_address='New place', company='Renamed' WHERE id=?", [clientId]);
    const again = await inv.getInvoice(db, i.id);
    assert.strictEqual(again.bill_to.address, '5 GT Road');
    assert.strictEqual(again.bill_to.name, 'Asha Traders');
    assert.strictEqual(again.seller.legal_name, 'Napnix Pvt Ltd');
});

async function allocate(db, clientId, invoiceId, amount) {
    const [r] = await db.query("INSERT INTO receipts (client_id, received_on, amount, method) VALUES (?, '2026-12-11', ?, 'upi')",
        [clientId, amount]);
    await db.query('INSERT INTO receipt_allocations (receipt_id, invoice_id, amount) VALUES (?,?,?)', [r.insertId, invoiceId, amount]);
    return r.insertId;
}

test('AC11: void without payments keeps the number; with an allocation is 409', { skip }, async () => {
    const { db, clientId } = await setup();
    const a = await inv.issue(db, await draft(db, clientId), 1);
    await inv.voidInvoice(db, a.id, 'Wrong amount', 1);
    const v = await inv.getInvoice(db, a.id);
    assert.deepStrictEqual([v.status, v.number, v.void_reason], ['void', 'NPX/26-27/0001', 'Wrong amount']);
    const b = await inv.issue(db, await draft(db, clientId), 1);
    await allocate(db, clientId, b.id, 1000);
    await rejects(inv.voidInvoice(db, b.id, 'x', 1), 409);
});

test('AC12: credit note reduces balance, numbered in its own series; over balance is 400', { skip }, async () => {
    const { db, clientId } = await setup();
    const i = await inv.issue(db, await draft(db, clientId), 1);
    const cnId = await inv.createCreditNote(db, i.id, { date: '2026-12-12', amount: 500, reason: 'Discount' }, 1);
    const after = await inv.getInvoice(db, i.id);
    assert.deepStrictEqual([after.balance, after.amount_credited, after.status], [2500, 500, 'partially_paid']);
    assert.strictEqual(after.credit_notes[0].id, cnId);
    assert.strictEqual(after.credit_notes[0].number, 'NPX-CN/26-27/0001');
    await rejects(inv.createCreditNote(db, i.id, { date: '2026-12-12', amount: 2500.01, reason: 'x' }, 1), 400, 'amount');
    await rejects(inv.voidInvoice(db, i.id, 'x', 1), 409);
});

test('credit note on a tax invoice splits taxable and tax', { skip }, async () => {
    const { db, clientId } = await setup({ settings: { ...SELLER, gstin: '03ABCDE1234F1Z5' }, stateCode: '07' });
    const i = await inv.issue(db, await draft(db, clientId, { lines: [line({ rate: 1000 })] }), 1);
    await inv.createCreditNote(db, i.id, { date: '2026-12-12', amount: 590, reason: 'Half' }, 1);
    const [[cn]] = await db.query('SELECT taxable, igst, cgst, total FROM credit_notes');
    assert.deepStrictEqual([cn.taxable, cn.igst, cn.cgst, cn.total].map(Number), [500, 90, 0, 590]);
});

test('recompute and getInvoice return numbers; overdue flag', { skip }, async () => {
    const { db, clientId } = await setup();
    const i = await inv.issue(db, await draft(db, clientId, { invoiceDate: '2026-04-01', dueDate: '2026-04-08' }), 1);
    await allocate(db, clientId, i.id, 1000);
    const r = await withTx(db, (conn) => inv.recompute(conn, i.id));
    assert.deepStrictEqual(r, { status: 'partially_paid', balance: 2000, amount_paid: 1000, amount_credited: 0 });
    const g = await inv.getInvoice(db, i.id);
    assert.strictEqual(g.overdue, true);
    assert.strictEqual(g.invoice_date, '2026-04-01');
    assert.strictEqual(typeof g.allocations[0].amount, 'number');
    await db.query("UPDATE receipts SET voided_at=NOW()");
    const r2 = await withTx(db, (conn) => inv.recompute(conn, i.id));
    assert.deepStrictEqual([r2.status, r2.balance], ['issued', 3000]);
});

test('AC3: createDraftFromCharge twice for one period gives null the second time', { skip }, async () => {
    const { db, clientId } = await setup();
    const [c] = await db.query(`INSERT INTO recurring_charges (client_id, description, revenue_line, amount, cycle, timing, anchor_day, next_invoice_date)
        VALUES (?, 'CRM Growth', 'crm_subscription', 2500, 'monthly', 'advance', 1, '2027-01-01')`, [clientId]);
    const [[charge]] = await db.query('SELECT * FROM recurring_charges WHERE id=?', [c.insertId]);
    const id = await inv.createDraftFromCharge(db, charge, '2027-01-01');
    const d = await inv.getInvoice(db, id);
    assert.deepStrictEqual([d.status, d.period_start, d.period_end, d.due_date, d.total],
        ['draft', '2027-01-01', '2027-01-31', '2027-01-08', 2500]);
    assert.strictEqual(d.lines[0].revenue_line, 'crm_subscription');
    assert.strictEqual(await inv.createDraftFromCharge(db, charge, '2027-01-01'), null);
});

test('autoInvoiceForPayment issues in the caller tx even with incomplete settings', { skip }, async () => {
    const { db, clientId } = await setup({ settings: null });
    const id = await withTx(db, (conn) => inv.autoInvoiceForPayment(conn,
        { tenantId: null, clientId, amount: 1500, date: '2026-12-15', description: 'Growth monthly' }));
    const i = await inv.getInvoice(db, id);
    assert.deepStrictEqual([i.status, i.number, i.total, i.balance], ['issued', 'NPX/26-27/0001', 1500, 1500]);
    assert.strictEqual(i.lines[0].revenue_line, 'crm_subscription');
});
