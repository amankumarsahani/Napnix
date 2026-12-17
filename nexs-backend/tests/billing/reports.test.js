const test = require('node:test');
const assert = require('node:assert');
const { skip, getDb, closeDb, resetBilling } = require('./helpers/db');
const { saveSettings } = require('../../services/billing/settings');
const inv = require('../../services/billing/invoices');
const rc = require('../../services/billing/receipts');
const rep = require('../../services/billing/reports');

test.after(closeDb);

const SELLER = { legal_name: 'Napnix Pvt Ltd', address: '1 Mall Road, Ludhiana', state: 'Punjab', state_code: '03', pan: 'AAAPN1234C', bank_details: 'HDFC 0001', upi_id: 'napnix@upi' };

async function setup(gstin = null) {
    const db = await getDb();
    await resetBilling(db);
    await saveSettings(db, gstin ? { ...SELLER, gstin: '03AAAAA0000A1Z5' } : SELLER);
    const [r] = await db.query(
        'INSERT INTO clients (name, company, email, state, state_code, gstin) VALUES (?,?,?,?,?,?)',
        ['Asha', 'Asha Traders', 'asha@x.in', 'Punjab', '03', gstin]);
    return { db, clientId: r.insertId };
}
async function issued(db, clientId, { rate = 3000, date = '2026-12-10', due = '2026-12-17', line = 'crm_subscription' } = {}) {
    const id = await inv.createDraft(db, {
        clientId, invoiceDate: date, dueDate: due,
        lines: [{ description: 'Service', revenueLine: line, quantity: 1, rate }],
    }, 1);
    await inv.issue(db, id, 1);
    return id;
}
const pay = (db, clientId, amount, allocations, o = {}) => rc.record(db, {
    clientId, receivedOn: '2026-12-12', amount, method: 'upi', reference: 'UTR1', allocations, ...o,
}, 1);
const addExpense = (db, o) => db.query(
    `INSERT INTO expenses (type, date, vendor, category, description, amount, tax_amount, account, payment_method, status, client_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [o.type || 'expense', o.date, o.vendor || 'V', o.category || 'Other', o.description || 'd', o.amount,
        o.tax || 0, o.account || 'bank', 'upi', o.status || 'approved', o.clientId || null]);

test('AC15: dues bucket totals equal sum of open balances', { skip }, async () => {
    const { db, clientId } = await setup();
    await issued(db, clientId, { rate: 1000, date: '2026-12-01', due: '2026-12-31' });   // current
    await issued(db, clientId, { rate: 2000, date: '2026-11-01', due: '2026-12-01' });   // 0-30 (16d)
    await issued(db, clientId, { rate: 3000, date: '2026-09-01', due: '2026-10-01' });   // 61-90 (77d)
    const paid = await issued(db, clientId, { rate: 500, date: '2026-09-01', due: '2026-09-02' });
    await pay(db, clientId, 500, [{ invoiceId: paid, amount: 500 }]);
    const part = await issued(db, clientId, { rate: 4000, date: '2026-01-01', due: '2026-01-10' }); // 90+
    await pay(db, clientId, 1000, [{ invoiceId: part, amount: 1000 }]);
    const rows = await rep.dues(db, { today: '2026-12-17' });
    assert.strictEqual(rows.length, 1);
    const r = rows[0];
    assert.strictEqual(r.name, 'Asha Traders');
    assert.deepStrictEqual([r.current, r.b0_30, r.b31_60, r.b61_90, r.b90], [1000, 2000, 0, 3000, 3000]);
    const [[s]] = await db.query("SELECT SUM(balance) AS b FROM invoices WHERE status IN ('issued','partially_paid')");
    assert.strictEqual(r.total, Number(s.b));
    assert.strictEqual(r.total, 9000);
    assert.strictEqual(typeof r.total, 'number');
    assert.strictEqual((await rep.dues(db, { today: '2026-12-17', clientId: clientId + 99 })).length, 0);
});

test('AC16: FY 26-27 sales register edges, credit note negative, void excluded', { skip }, async () => {
    const { db, clientId } = await setup('03ABCDE1234F1Z5');
    const a = await issued(db, clientId, { rate: 1000, date: '2027-03-31', due: '2027-04-07' });
    await issued(db, clientId, { rate: 2000, date: '2027-04-01', due: '2027-04-08' });
    const v = await issued(db, clientId, { rate: 4000, date: '2027-02-01', due: '2027-02-08' });
    await inv.voidInvoice(db, v, 'oops', 1);
    await inv.createCreditNote(db, a, { date: '2027-03-31', amount: 500, reason: 'disc' }, 1);
    const csv = await rep.salesRegisterCsv(db, { from: '2026-04-01', to: '2027-03-31' });
    assert.ok(csv.startsWith('﻿Number,Date,Customer,GSTIN,Taxable,CGST,SGST,IGST,Total,Status\r\n'));
    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    assert.strictEqual(lines.length, 3); // header, invoice, credit note
    assert.ok(lines.some((l) => l.startsWith('NPX/26-27/0001,2027-03-31,Asha Traders,03ABCDE1234F1Z5,1000.00,90.00,90.00,0.00,1180.00,')));
    const cn = lines.find((l) => l.startsWith('NPX-CN/'));
    assert.ok(cn.includes(',-423.72,-38.14,-38.14,0.00,-500.00,'), cn);
    assert.ok(!csv.includes('2027-04-01'));
    assert.ok(!csv.includes('NPX/26-27/0002'));
});

test('AC17: gst threshold warns at 1500000', { skip }, async () => {
    const { db, clientId } = await setup();
    await issued(db, clientId, { rate: 1499999, date: '2026-12-01' });
    let g = await rep.gstThreshold(db, { today: '2026-12-17' });
    assert.deepStrictEqual(g, { fy: '26-27', turnover: 1499999, limit: 2000000, warnAt: 1500000, warn: false });
    await issued(db, clientId, { rate: 1, date: '2026-12-02' });
    g = await rep.gstThreshold(db, { today: '2026-12-17' });
    assert.deepStrictEqual([g.turnover, g.warn], [1500000, true]);
    // other FY does not count
    g = await rep.gstThreshold(db, { today: '2027-04-02' });
    assert.deepStrictEqual([g.fy, g.turnover, g.warn], ['27-28', 0, false]);
});

test('gst threshold adds legacy receipts in the FY, not voided or plain ones', { skip }, async () => {
    const { db, clientId } = await setup();
    await issued(db, clientId, { rate: 1000, date: '2026-12-01' });
    const legacy = (date, amount, voided = null) => db.query(
        'INSERT INTO receipts (client_id, received_on, amount, method, is_legacy, voided_at) VALUES (?,?,?,?,1,?)',
        [clientId, date, amount, 'cash', voided]);
    await legacy('2026-06-10', '700.50');
    await legacy('2026-07-10', 300, new Date());
    await legacy('2026-03-31', 900); // FY 25-26
    await db.query("INSERT INTO receipts (client_id, received_on, amount, method) VALUES (?, '2026-12-05', 1000, 'upi')", [clientId]);
    const g = await rep.gstThreshold(db, { today: '2026-12-17' });
    assert.strictEqual(g.turnover, 1700.5);
});

test('AC14: capital stays out of profit income and expense', { skip }, async () => {
    const { db, clientId } = await setup();
    await issued(db, clientId, { rate: 1000, date: '2026-12-01' });
    await addExpense(db, { type: 'capital', date: '2026-12-05', category: 'Capital In', amount: 50000 });
    await addExpense(db, { type: 'capital', date: '2026-12-06', category: 'Capital Out', amount: 7000 });
    await addExpense(db, { date: '2026-12-07', amount: 300 });
    await addExpense(db, { date: '2026-12-07', amount: 999, status: 'pending' });
    await addExpense(db, { date: '2026-12-07', amount: 999, status: 'rejected' });
    const [e] = await addExpense(db, { date: '2026-12-08', amount: 999 });
    await db.query('UPDATE expenses SET deleted_at=NOW() WHERE id=?', [e.insertId]);
    await addExpense(db, { type: 'deposit', date: '2026-12-09', category: 'Sales', amount: 888 });
    const p = await rep.profit(db, { from: '2026-12-01', to: '2026-12-31', basis: 'invoiced' });
    assert.deepStrictEqual(p.byMonth, [{ month: '2026-12', income: 1000, expense: 300, profit: 700 }]);
    assert.deepStrictEqual(p.capital, { in: 50000, out: 7000 });
    assert.deepStrictEqual(p.byLine, [{ line: 'crm_subscription', amount: 1000 }]);
});

test('profit invoiced: credit notes are a negative line; GST is not income', { skip }, async () => {
    const { db, clientId } = await setup('03ABCDE1234F1Z5');
    const a = await issued(db, clientId, { rate: 1000, date: '2026-12-01', line: 'web_services' });
    await inv.createCreditNote(db, a, { date: '2026-12-15', amount: 118 }, 1);
    const p = await rep.profit(db, { from: '2026-12-01', to: '2026-12-31', basis: 'invoiced' });
    assert.strictEqual(p.byMonth[0].income, 900);
    assert.deepStrictEqual(p.byLine, [{ line: 'web_services', amount: 1000 }, { line: 'credit_notes', amount: -100 }]);
});

test('profit received: allocations split by line, unallocated and legacy fall back', { skip }, async () => {
    const { db, clientId } = await setup();
    const a = await issued(db, clientId, { rate: 3000, line: 'web_services' });
    await pay(db, clientId, 5000, [{ invoiceId: a, amount: 3000 }], { revenueLine: 'ads_management' });
    await db.query(
        "INSERT INTO receipts (client_id, received_on, amount, method, is_legacy) VALUES (?, '2026-12-20', 700, 'cash', 1)", [clientId]);
    const [r] = await db.query(
        "INSERT INTO receipts (client_id, received_on, amount, method) VALUES (?, '2026-12-21', 111, 'cash')", [clientId]);
    const v = await pay(db, clientId, 900, [], {});
    await db.query('UPDATE receipts SET voided_at=NOW() WHERE id=?', [v.id]);
    const p = await rep.profit(db, { from: '2026-12-01', to: '2026-12-31', basis: 'received' });
    const by = Object.fromEntries(p.byLine.map((x) => [x.line, x.amount]));
    assert.deepStrictEqual(by, { web_services: 3000, ads_management: 2000, unassigned: 811 });
    assert.strictEqual(p.byMonth[0].income, 5811);
    assert.ok(r.insertId);
});

test('collections include legacy receipts, exclude voided', { skip }, async () => {
    const { db, clientId } = await setup();
    const a = await issued(db, clientId, { rate: 3000, line: 'web_services' });
    await pay(db, clientId, 3000, [{ invoiceId: a, amount: 3000 }]);
    await db.query(
        "INSERT INTO receipts (client_id, received_on, amount, method, is_legacy, revenue_line) VALUES (?, '2026-11-05', 700, 'cash', 1, 'ads_management')", [clientId]);
    const v = await pay(db, clientId, 900, []);
    await db.query('UPDATE receipts SET voided_at=NOW() WHERE id=?', [v.id]);
    const c = await rep.collections(db, { from: '2026-11-01', to: '2026-12-31' });
    assert.deepStrictEqual(c.byMonth, [{ month: '2026-11', amount: 700 }, { month: '2026-12', amount: 3000 }]);
    assert.deepStrictEqual(c.byClient, [{ client_id: clientId, name: 'Asha Traders', amount: 3700 }]);
    assert.deepStrictEqual(c.byLine, [{ line: 'web_services', amount: 3000 }, { line: 'ads_management', amount: 700 }]);
    const f = await rep.collections(db, { from: '2026-11-01', to: '2026-12-31', revenueLine: 'ads_management' });
    assert.deepStrictEqual(f.byMonth, [{ month: '2026-11', amount: 700 }]);
});

test('unlinkedDeposits counts customer-income deposits with no receipt, customer set or not', { skip }, async () => {
    const { db, clientId } = await setup();
    await addExpense(db, { type: 'deposit', date: '2026-12-01', category: 'Sales', amount: 10 });
    await addExpense(db, { type: 'deposit', date: '2026-12-01', category: 'Client Payment', amount: 10 });
    await addExpense(db, { type: 'deposit', date: '2026-12-01', category: 'Sales', amount: 10, clientId });
    await addExpense(db, { type: 'deposit', date: '2026-12-01', category: 'Interest', amount: 10 });
    const [d] = await addExpense(db, { type: 'deposit', date: '2026-12-01', category: 'Sales', amount: 10 });
    await db.query('UPDATE expenses SET deleted_at=NOW() WHERE id=?', [d.insertId]);
    assert.strictEqual(await rep.unlinkedDeposits(db), 3);
});

test('receipts and expense registers; csv escaping and formula guard', { skip }, async () => {
    const { db, clientId } = await setup();
    await db.query("UPDATE clients SET company='=EVIL, \"Co\"' WHERE id=?", [clientId]);
    const a = await issued(db, clientId);
    await pay(db, clientId, 1000, [{ invoiceId: a, amount: 1000 }], { reference: 'a,b' });
    await addExpense(db, { date: '2026-12-05', vendor: '+cmd', category: 'Hosting', description: 'x\ny', amount: 118, tax: 18, account: 'bank' });
    await addExpense(db, { date: '2026-12-05', amount: 5, status: 'pending' });
    const r = await rep.receiptsRegisterCsv(db, { from: '2026-12-01', to: '2026-12-31' });
    assert.ok(r.startsWith('﻿'));
    assert.ok(r.includes('"\'=EVIL, ""Co"""'), r);
    assert.ok(r.includes('"a,b"'));
    assert.ok(r.includes(',1000.00,'));
    const e = await rep.expenseRegisterCsv(db, { from: '2026-12-01', to: '2026-12-31' });
    assert.ok(e.startsWith('﻿Date,Vendor,Category,Description,Amount,GST,Account,Method\r\n'));
    const rows = e.slice(1).split('\r\n').filter(Boolean);
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[1], "2026-12-05,'+cmd,Hosting,\"x\ny\",118.00,18.00,bank,upi");
});
