const test = require('node:test');
const assert = require('node:assert');
const { skip, getDb, closeDb, resetBilling } = require('./helpers/db');
const { withTx, BillingError } = require('../../services/billing/db');
const { nextNumber } = require('../../services/billing/numbering');

test.after(closeDb);

const num = (db, kind, date) => withTx(db, c => nextNumber(c, kind, date, 'NPX'));

test('sequential numbers in one FY', { skip }, async () => {
    const db = await getDb(); await resetBilling(db);
    assert.strictEqual(await num(db, 'invoice', '2026-12-17'), 'NPX/26-27/0001');
    assert.strictEqual(await num(db, 'invoice', '2027-03-31'), 'NPX/26-27/0002');
});

test('new FY restarts at 0001', { skip }, async () => {
    const db = await getDb(); await resetBilling(db);
    await num(db, 'invoice', '2027-03-31');
    assert.strictEqual(await num(db, 'invoice', '2027-04-01'), 'NPX/27-28/0001');
});

test('credit notes have their own counter', { skip }, async () => {
    const db = await getDb(); await resetBilling(db);
    await num(db, 'invoice', '2026-12-17');
    assert.strictEqual(await num(db, 'credit_note', '2026-12-17'), 'NPX-CN/26-27/0001');
});

test('10 parallel transactions get distinct numbers', { skip }, async () => {
    const db = await getDb(); await resetBilling(db);
    const r = await Promise.all(Array.from({ length: 10 }, () => num(db, 'invoice', '2026-12-17')));
    assert.strictEqual(new Set(r).size, 10);
    assert.deepStrictEqual([...r].sort(), Array.from({ length: 10 }, (_, i) => `NPX/26-27/${String(i + 1).padStart(4, '0')}`));
});

test('withTx rolls back on error and BillingError keeps fields', { skip }, async () => {
    const db = await getDb(); await resetBilling(db);
    await assert.rejects(withTx(db, async c => { await nextNumber(c, 'invoice', '2026-12-17', 'NPX'); throw new BillingError(400, 'x', 'f', { a: 1 }); }),
        e => e.status === 400 && e.field === 'f' && e.extra.a === 1 && e.message === 'x');
    assert.strictEqual(await num(db, 'invoice', '2026-12-17'), 'NPX/26-27/0001');
});
