const test = require('node:test');
const assert = require('node:assert');
const { skip, getDb, closeDb, resetBilling } = require('./helpers/db');
const { saveSettings } = require('../../services/billing/settings');
const { creditOf } = require('../../services/billing/customers');
const inv = require('../../services/billing/invoices');
const rc = require('../../services/billing/receipts');

test.after(closeDb);

const SELLER = { legal_name: 'Napnix Pvt Ltd', address: '1 Mall Road, Ludhiana', state: 'Punjab', state_code: '03', pan: 'AAAPN1234C', bank_details: 'HDFC 0001', upi_id: 'napnix@upi' };

async function setup() {
    const db = await getDb();
    await resetBilling(db);
    await saveSettings(db, SELLER);
    const [r] = await db.query(
        'INSERT INTO clients (name, company, email, state, state_code) VALUES (?,?,?,?,?)',
        ['Asha', 'Asha Traders', 'asha@x.in', 'Punjab', '03']);
    return { db, clientId: r.insertId };
}
async function issued(db, clientId, rate = 3000, revenueLine = 'crm_subscription') {
    const id = await inv.createDraft(db, {
        clientId, invoiceDate: '2026-12-10', dueDate: '2026-12-17',
        lines: [{ description: 'Service', revenueLine, quantity: 1, rate }],
    }, 1);
    await inv.issue(db, id, 1);
    return id;
}
const pay = (db, clientId, amount, allocations, o = {}) => rc.record(db, {
    clientId, receivedOn: '2026-12-12', amount, method: 'upi', reference: 'UTR123', allocations, ...o,
}, 1);
const deposits = async (db, receiptId) => (await db.query(
    "SELECT * FROM expenses WHERE source_type='receipt' AND source_id=? ORDER BY type", [receiptId]))[0];
const rejects = (p, status) => assert.rejects(p, (e) => { assert.strictEqual(e.status, status, e.message); return true; });

test('AC8: partial payment posts one upi deposit', { skip }, async () => {
    const { db, clientId } = await setup();
    const id = await issued(db, clientId);
    const r = await pay(db, clientId, 1000, [{ invoiceId: id, amount: 1000 }]);
    assert.strictEqual(r.amount, 1000);
    assert.deepStrictEqual(r.allocations.map((a) => [a.invoice_id, a.amount]), [[id, 1000]]);
    const i = await inv.getInvoice(db, id);
    assert.deepStrictEqual([i.status, i.balance], ['partially_paid', 2000]);
    const exp = await deposits(db, r.id);
    assert.strictEqual(exp.length, 1);
    assert.strictEqual(exp[0].type, 'deposit');
    assert.strictEqual(exp[0].account, 'upi');
    assert.strictEqual(exp[0].payment_method, 'upi');
    assert.strictEqual(exp[0].status, 'approved');
    assert.strictEqual(exp[0].category, 'Subscription Revenue');
    assert.strictEqual(exp[0].vendor, 'Asha Traders');
    assert.strictEqual(exp[0].client_id, clientId);
    assert.strictEqual(Number(exp[0].amount), 1000);
});

test('AC9: overpay keeps credit, allocateCredit uses it', { skip }, async () => {
    const { db, clientId } = await setup();
    const a = await issued(db, clientId, 3000, 'web_services');
    const r = await pay(db, clientId, 5000, [{ invoiceId: a, amount: 3000 }]);
    assert.strictEqual((await inv.getInvoice(db, a)).status, 'paid');
    assert.strictEqual(await creditOf(db, clientId), 2000);
    assert.strictEqual((await deposits(db, r.id))[0].category, 'Client Payment');
    const b = await issued(db, clientId, 1500);
    await rc.allocateCredit(db, { receiptId: r.id, invoiceId: b, amount: 1500 });
    assert.strictEqual((await inv.getInvoice(db, b)).status, 'paid');
    assert.strictEqual(await creditOf(db, clientId), 500);
    const c = await issued(db, clientId, 1000);
    await rejects(rc.allocateCredit(db, { receiptId: r.id, invoiceId: c, amount: 600 }), 400);
});

test('over-allocation is 400', { skip }, async () => {
    const { db, clientId } = await setup();
    const a = await issued(db, clientId);
    const b = await issued(db, clientId);
    await rejects(pay(db, clientId, 4000, [{ invoiceId: a, amount: 3500 }]), 400);
    await rejects(pay(db, clientId, 1000, [{ invoiceId: a, amount: 600 }, { invoiceId: b, amount: 600 }]), 400);
    await rejects(pay(db, clientId, 1000, [{ invoiceId: a, amount: 0 }]), 400);
    const [[n]] = await db.query('SELECT COUNT(*) AS n FROM receipts');
    assert.strictEqual(n.n, 0);
});

test('allocation to a draft invoice is 409', { skip }, async () => {
    const { db, clientId } = await setup();
    const d = await inv.createDraft(db, {
        clientId, invoiceDate: '2026-12-10', dueDate: '2026-12-17',
        lines: [{ description: 'x', quantity: 1, rate: 100 }],
    }, 1);
    await rejects(pay(db, clientId, 100, [{ invoiceId: d, amount: 100 }]), 409);
});

test('same idempotencyKey twice returns one receipt', { skip }, async () => {
    const { db, clientId } = await setup();
    const id = await issued(db, clientId);
    const one = await pay(db, clientId, 1000, [{ invoiceId: id, amount: 1000 }], { idempotencyKey: 'k1' });
    const two = await pay(db, clientId, 1000, [{ invoiceId: id, amount: 1000 }], { idempotencyKey: 'k1' });
    assert.strictEqual(two.id, one.id);
    const [[n]] = await db.query('SELECT COUNT(*) AS n FROM receipts');
    assert.strictEqual(n.n, 1);
    assert.strictEqual((await inv.getInvoice(db, id)).balance, 2000);
    const [both] = await Promise.all([1, 2].map(() =>
        pay(db, clientId, 500, [], { method: 'razorpay', razorpayPaymentId: 'pay_X' })));
    const again = await pay(db, clientId, 500, [], { method: 'razorpay', razorpayPaymentId: 'pay_X' });
    assert.strictEqual(again.id, both.id);
    const [[m]] = await db.query("SELECT COUNT(*) AS n FROM receipts WHERE razorpay_payment_id='pay_X'");
    assert.strictEqual(m.n, 1);
});

test('receipt totals are numbers', { skip }, async () => {
    const { db, clientId } = await setup();
    const id = await issued(db, clientId);
    await pay(db, clientId, 1000.5, [{ invoiceId: id, amount: 500.25 }]);
    const i = await inv.getInvoice(db, id);
    assert.strictEqual(typeof i.balance, 'number');
    assert.strictEqual(i.balance, 2499.75);
    const credit = await creditOf(db, clientId);
    assert.strictEqual(typeof credit, 'number');
    assert.strictEqual(credit, 500.25);
});

test('fee posts one Banking & Finance expense', { skip }, async () => {
    const { db, clientId } = await setup();
    const id = await issued(db, clientId);
    const r = await pay(db, clientId, 3000, [{ invoiceId: id, amount: 3000 }],
        { method: 'razorpay', razorpayPaymentId: 'pay_F', fee: { amount: 195, date: '2026-12-13' } });
    const exp = await deposits(db, r.id);
    assert.deepStrictEqual(exp.map((e) => e.type), ['expense', 'deposit']);
    const fee = exp[0];
    assert.deepStrictEqual([fee.category, fee.account, fee.vendor, Number(fee.amount)], ['Banking & Finance', 'bank', 'Razorpay', 195]);
    assert.strictEqual(exp[1].account, 'bank');
    assert.strictEqual(exp[1].payment_method, 'other');
});

test('void receipt reverses invoice and finance', { skip }, async () => {
    const { db, clientId } = await setup();
    const id = await issued(db, clientId);
    const before = await creditOf(db, clientId);
    const r = await pay(db, clientId, 3500, [{ invoiceId: id, amount: 3000 }],
        { method: 'razorpay', razorpayPaymentId: 'pay_V', fee: { amount: 70 } });
    assert.strictEqual(await creditOf(db, clientId), 500);
    const v = await rc.voidReceipt(db, r.id, 7);
    assert.ok(v.voided_at);
    const i = await inv.getInvoice(db, id);
    assert.deepStrictEqual([i.status, i.balance], ['issued', 3000]);
    const exp = await deposits(db, r.id);
    assert.strictEqual(exp.length, 2);
    for (const e of exp) { assert.ok(e.deleted_at); assert.strictEqual(e.deleted_by, 7); }
    assert.strictEqual(await creditOf(db, clientId), before);
    await rejects(rc.voidReceipt(db, r.id, 7), 409);
});

test('legacy receipt links the old deposit and adds no credit', { skip }, async () => {
    const { db, clientId } = await setup();
    const [e] = await db.query(
        "INSERT INTO expenses (type, date, amount, category, payment_method, account, status) VALUES ('deposit','2026-05-01',2500,'Client Payment','upi','upi','approved')");
    const r = await pay(db, clientId, 2500, [], { isLegacy: true, legacyExpenseId: e.insertId, revenueLine: 'web_services' });
    assert.strictEqual(r.is_legacy, 1);
    const exp = await deposits(db, r.id);
    assert.deepStrictEqual(exp.map((x) => x.id), [e.insertId]);
    assert.strictEqual(exp[0].client_id, clientId);
    const [[n]] = await db.query('SELECT COUNT(*) AS n FROM expenses');
    assert.strictEqual(n.n, 1);
    assert.strictEqual(await creditOf(db, clientId), 0);
    await rejects(pay(db, clientId, 2500, [], { isLegacy: true, legacyExpenseId: e.insertId }), 409);
    await rc.voidReceipt(db, r.id, 1);
    const [[back]] = await db.query('SELECT * FROM expenses WHERE id=?', [e.insertId]);
    assert.deepStrictEqual([back.source_type, back.source_id, back.client_id, back.deleted_at], [null, null, null, null]);
});

test('concurrent allocateCredit cannot spend the same credit twice', { skip }, async () => {
    const { db, clientId } = await setup();
    const a = await issued(db, clientId);
    const r = await pay(db, clientId, 5000, [{ invoiceId: a, amount: 3000 }]);
    const b = await issued(db, clientId, 1500);
    const c = await issued(db, clientId, 1500);
    const out = await Promise.allSettled([b, c].map((invoiceId) =>
        rc.allocateCredit(db, { receiptId: r.id, invoiceId, amount: 1500 })));
    assert.deepStrictEqual(out.map((o) => o.status).sort(), ['fulfilled', 'rejected']);
    assert.strictEqual(out.find((o) => o.status === 'rejected').reason.status, 400);
    assert.strictEqual(await creditOf(db, clientId), 500);
});

test('concurrent payments cannot overpay one invoice', { skip }, async () => {
    const { db, clientId } = await setup();
    const a = await issued(db, clientId);
    const out = await Promise.allSettled([1, 2].map(() => pay(db, clientId, 2000, [{ invoiceId: a, amount: 2000 }])));
    assert.deepStrictEqual(out.map((o) => o.status).sort(), ['fulfilled', 'rejected']);
    assert.strictEqual(out.find((o) => o.status === 'rejected').reason.status, 400);
    assert.strictEqual((await inv.getInvoice(db, a)).balance, 1000);
    assert.strictEqual(await creditOf(db, clientId), 0);
});

test('legacy deposit of another customer is 400; same customer keeps client_id after void', { skip }, async () => {
    const { db, clientId } = await setup();
    const [o] = await db.query("INSERT INTO clients (name) VALUES ('Other')");
    const dep = async (cid) => (await db.query(
        "INSERT INTO expenses (type, date, amount, category, payment_method, account, status, client_id) VALUES ('deposit','2026-05-01',900,'Client Payment','upi','upi','approved',?)",
        [cid]))[0].insertId;
    const other = await dep(o.insertId);
    await assert.rejects(pay(db, clientId, 900, [], { isLegacy: true, legacyExpenseId: other }),
        (e) => e.status === 400 && e.field === 'client_id');
    const own = await dep(clientId);
    const r = await pay(db, clientId, 900, [], { isLegacy: true, legacyExpenseId: own });
    await rc.voidReceipt(db, r.id, 1);
    const [[back]] = await db.query('SELECT source_type, source_id, client_id, deleted_at FROM expenses WHERE id=?', [own]);
    assert.deepStrictEqual([back.source_type, back.source_id, back.client_id, back.deleted_at], [null, null, clientId, null]);
});
