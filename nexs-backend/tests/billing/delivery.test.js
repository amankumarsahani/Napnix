const test = require('node:test');
const assert = require('node:assert');
const { skip, getDb, closeDb, resetBilling } = require('./helpers/db');
const { saveSettings } = require('../../services/billing/settings');
const inv = require('../../services/billing/invoices');
const delivery = require('../../services/billing/delivery');

test.after(closeDb);

const SELLER = { legal_name: 'Napnix Pvt Ltd', address: '1 Mall Road', state: 'Punjab', state_code: '03', upi_id: 'napnix@upi' };

async function setup({ email = 'asha@x.in', overdue = 0, rate = 7000 } = {}) {
    const db = await getDb();
    await resetBilling(db);
    await saveSettings(db, SELLER);
    const [r] = await db.query(
        'INSERT INTO clients (name, company, email, billing_address, state, state_code) VALUES (?,?,?,?,?,?)',
        ['Asha', 'Asha Traders', email, '5 GT Road', 'Punjab', '03']);
    const ids = [];
    for (let i = 0; i < Math.max(overdue, 1); i++) {
        const id = await inv.createDraft(db, {
            clientId: r.insertId, invoiceDate: '2026-01-01', dueDate: '2026-01-08',
            lines: [{ description: 'CRM', revenueLine: 'crm_subscription', quantity: 1, rate }],
        }, 1);
        await inv.issue(db, id, 1);
        ids.push(id);
    }
    return { db, clientId: r.insertId, ids };
}

function fakes(db, o = {}) {
    const calls = { rz: [], pdf: [], mail: [] };
    const deps = {
        pool: db,
        razorpay: { createAmountPaymentLink: async (a) => { calls.rz.push(a); if (o.rzFail) throw new Error('rz down'); return { id: 'plink_1', short_url: 'https://rzp.io/i/abc' }; } },
        pdf: { generateFromHtml: async (h) => { calls.pdf.push(h); return Buffer.from('%PDF'); } },
        email: { sendEmail: async (m) => { calls.mail.push(m); if (o.mailFail && calls.mail.length <= o.mailFail) throw new Error('smtp down'); return {}; } },
        templates: {
            findBySlug: async () => ({ content: '<p>{{invoice_number}}|{{total_amount}}|{{payment_instructions}}</p>' }),
            renderTemplate: (c, v) => c.replace(/\{\{(\w+)\}\}/g, (_, k) => v[k] ?? ''),
        },
    };
    return { deps, calls };
}

const row = async (db, id) => (await db.query('SELECT * FROM invoices WHERE id=?', [id]))[0][0];

test('AC4: 7000 invoice sends 7,000.00 and link amount 7000', { skip }, async () => {
    const { db, ids } = await setup();
    const { deps, calls } = fakes(db);
    const r = await delivery.sendInvoice(deps, ids[0]);
    assert.strictEqual(calls.rz[0].amount, 7000);
    assert.match(calls.pdf[0], /7,000\.00/);
    assert.deepStrictEqual(calls.rz[0].notes.source, 'billing_invoice');
    assert.strictEqual(calls.mail[0].subject.startsWith('Invoice NPX/'), true);
    assert.ok(calls.mail[0].subject.endsWith(' - Napnix'));
    assert.match(calls.mail[0].html, /7,000\.00/);
    assert.strictEqual(calls.mail[0].attachments.length, 1);
    assert.strictEqual(r.payment_link_url, 'https://rzp.io/i/abc');
    const i = await row(db, ids[0]);
    assert.ok(i.sent_at); assert.strictEqual(i.send_error, null);
    assert.strictEqual(i.payment_link_id, 'plink_1');
});

test('razorpay fails: email still sent, send_error mentions link, status issued', { skip }, async () => {
    const { db, ids } = await setup();
    const { deps, calls } = fakes(db, { rzFail: true });
    const r = await delivery.sendInvoice(deps, ids[0]);
    assert.strictEqual(calls.mail.length, 1);
    assert.ok(!calls.mail[0].html.includes('rzp.io'));
    assert.match(r.send_error, /link/i);
    const i = await row(db, ids[0]);
    assert.match(i.send_error, /link/i);
    assert.strictEqual(i.status, 'issued');
});

test('smtp fails then retry clears send_error', { skip }, async () => {
    const { db, ids } = await setup();
    const { deps } = fakes(db, { mailFail: 1 });
    const r1 = await delivery.sendInvoice(deps, ids[0]);
    assert.match(r1.send_error, /smtp down/);
    assert.strictEqual((await row(db, ids[0])).sent_at, null);
    const r2 = await delivery.sendInvoice(deps, ids[0]);
    assert.ok(r2.sent_at);
    const i = await row(db, ids[0]);
    assert.strictEqual(i.send_error, null);
    assert.ok(i.sent_at);
});

test('customer with no email: send_error, email not called', { skip }, async () => {
    const { db, ids } = await setup({ email: null });
    const { deps, calls } = fakes(db);
    const r = await delivery.sendInvoice(deps, ids[0]);
    assert.strictEqual(r.send_error, 'Customer has no email');
    assert.strictEqual(calls.mail.length, 0);
    assert.strictEqual((await row(db, ids[0])).send_error, 'Customer has no email');
});

test('draft or void invoice cannot be sent (409)', { skip }, async () => {
    const { db, clientId } = await setup();
    const id = await inv.createDraft(db, { clientId, invoiceDate: '2026-01-01', dueDate: '2026-01-08',
        lines: [{ description: 'x', revenueLine: 'other', quantity: 1, rate: 10 }] }, 1);
    const { deps } = fakes(db);
    await assert.rejects(delivery.sendInvoice(deps, id), (e) => e.status === 409);
    await assert.rejects(delivery.ensurePaymentLink(deps, id), (e) => e.status === 409);
});

test('ensurePaymentLink reuses an existing link', { skip }, async () => {
    const { db, ids } = await setup();
    const { deps, calls } = fakes(db);
    await delivery.ensurePaymentLink(deps, ids[0]);
    assert.strictEqual(await delivery.ensurePaymentLink(deps, ids[0]), 'https://rzp.io/i/abc');
    assert.strictEqual(calls.rz.length, 1);
});

test('sendReminder: 2 overdue invoices, one email listing both', { skip }, async () => {
    const { db, clientId, ids } = await setup({ overdue: 2 });
    const { deps, calls } = fakes(db);
    const r = await delivery.sendReminder(deps, clientId);
    assert.deepStrictEqual(r, { sent: true, invoices: 2 });
    assert.strictEqual(calls.mail.length, 1);
    assert.strictEqual(calls.mail[0].subject, 'Payment reminder - Napnix');
    const nums = (await db.query('SELECT number FROM invoices WHERE id IN (?)', [ids]))[0].map((x) => x.number);
    for (const n of nums) assert.ok(calls.mail[0].html.includes(n));
    assert.ok((await row(db, ids[0])).reminder_sent_at);
});

test('sendReminder with nothing overdue sends nothing', { skip }, async () => {
    const { db, clientId, ids } = await setup();
    await db.query("UPDATE invoices SET due_date='2999-01-01' WHERE id=?", [ids[0]]);
    const { deps, calls } = fakes(db);
    assert.deepStrictEqual(await delivery.sendReminder(deps, clientId), { sent: false, invoices: 0 });
    assert.strictEqual(calls.mail.length, 0);
});
