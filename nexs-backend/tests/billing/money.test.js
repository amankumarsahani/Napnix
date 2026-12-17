const { test } = require('node:test');
const assert = require('node:assert/strict');
const m = require('../../services/billing/money');

test('fyOf boundaries', () => {
  assert.equal(m.fyOf('2027-03-31'), '26-27');
  assert.equal(m.fyOf('2027-04-01'), '27-28');
});
test('fyOf ignores process TZ', () => {
  const old = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try { assert.equal(m.fyOf('2027-04-01'), '27-28'); } finally { process.env.TZ = old; if (old === undefined) delete process.env.TZ; }
});
test('fyRange', () => assert.deepEqual(m.fyRange('26-27'), { from: '2026-04-01', to: '2027-03-31' }));
test('formatNumber', () => {
  assert.equal(m.formatNumber('NPX', 'invoice', '26-27', 1), 'NPX/26-27/0001');
  assert.equal(m.formatNumber('NPX', 'credit_note', '26-27', 12), 'NPX-CN/26-27/0012');
});
test('computeTotals', () => {
  const l = [{ quantity: 1, rate: 1000, taxRate: 18 }];
  const none = m.computeTotals(l, { gstin: '', sellerStateCode: '09', buyerStateCode: '09' });
  assert.equal(none.isTaxInvoice, false);
  assert.deepEqual([none.cgst, none.sgst, none.igst, none.total], [0, 0, 0, 1000]);
  const same = m.computeTotals(l, { gstin: 'G', sellerStateCode: '09', buyerStateCode: '09' });
  assert.deepEqual([same.cgst, same.sgst, same.igst, same.total, same.isTaxInvoice], [90, 90, 0, 1180, true]);
  const other = m.computeTotals(l, { gstin: 'G', sellerStateCode: '09', buyerStateCode: '27' });
  assert.deepEqual([other.cgst, other.igst, other.total], [0, 180, 1180]);
  const r = m.computeTotals([{ quantity: 3, rate: 333.33, taxRate: 0 }], { gstin: '', sellerStateCode: '09', buyerStateCode: '09' });
  assert.equal(r.lines[0].amount, 999.99);
});
test('invoiceStatus', () => {
  assert.equal(m.invoiceStatus({ status: 'issued', total: 3000, paid: 1000, credited: 0 }), 'partially_paid');
  assert.equal(m.invoiceStatus({ status: 'issued', total: 3000, paid: 2500, credited: 500 }), 'paid');
  assert.equal(m.invoiceStatus({ status: 'issued', total: 3000, paid: 0, credited: 0 }), 'issued');
  assert.equal(m.invoiceStatus({ status: 'draft', total: 3000, paid: 3000, credited: 0 }), 'draft');
  assert.equal(m.invoiceStatus({ status: 'void', total: 3000, paid: 0, credited: 0 }), 'void');
});
test('ageBucket', () => {
  const t = '2027-06-30';
  const due = (n) => { const d = new Date(Date.UTC(2027, 5, 30) - n * 86400000); return d.toISOString().slice(0, 10); };
  const got = [0, 1, 30, 31, 60, 61, 90, 91].map((n) => m.ageBucket(due(n), t));
  assert.deepEqual(got, ['current', '0-30', '0-30', '31-60', '31-60', '61-90', '61-90', '90+']);
  assert.equal(m.ageBucket('2027-07-05', t), 'current');
});
test('addCycle clamps and recovers anchor day', () => {
  assert.equal(m.addCycle('2027-01-31', 'monthly', 31), '2027-02-28');
  assert.equal(m.addCycle('2027-02-28', 'monthly', 31), '2027-03-31');
  assert.equal(m.addCycle('2027-11-15', 'quarterly', 15), '2028-02-15');
  assert.equal(m.addCycle('2027-02-15', 'yearly', 15), '2028-02-15');
});
test('periodFor', () => {
  assert.deepEqual(m.periodFor('2027-02-01', 'monthly', 'advance'), { start: '2027-02-01', end: '2027-02-28' });
  assert.deepEqual(m.periodFor('2027-02-01', 'monthly', 'arrears'), { start: '2027-01-01', end: '2027-01-31' });
});
test('periodFor follows the anchor day: 31 Jan, 28 Feb, 31 Mar periods touch, never overlap', () => {
  for (const timing of ['advance', 'arrears']) {
    const ps = ['2027-01-31', '2027-02-28', '2027-03-31'].map((d) => m.periodFor(d, 'monthly', timing, 31));
    for (let i = 1; i < ps.length; i++) assert.equal(ps[i].start, m.addDays(ps[i - 1].end, 1), `${timing} ${i}`);
  }
  assert.deepEqual(m.periodFor('2027-02-28', 'monthly', 'arrears', 31), { start: '2027-01-31', end: '2027-02-27' });
  assert.deepEqual(m.periodFor('2027-02-28', 'monthly', 'advance', 31), { start: '2027-02-28', end: '2027-03-30' });
});
test('parseAmount / round2', () => {
  assert.equal(m.parseAmount('1,000'), null);
  assert.equal(m.parseAmount('₹5'), null);
  assert.equal(m.parseAmount(''), null);
  assert.equal(m.parseAmount('abc'), null);
  assert.equal(m.parseAmount(NaN), null);
  assert.equal(m.parseAmount(0), null);
  assert.equal(m.parseAmount('-5'), null);
  assert.equal(m.parseAmount('999.995'), 1000);
  assert.equal(m.parseAmount('1000.50'), 1000.5);
  assert.equal(m.round2('1.005'), 1.01);
  assert.equal(m.round2(-1.005), -1.01);
});
