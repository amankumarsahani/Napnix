const test = require('node:test');
const assert = require('node:assert');
const { renderInvoiceHtml } = require('../../services/billing/invoiceHtml');

const base = (o = {}) => ({
    number: 'NPX/26-27/0001', is_tax_invoice: false, invoice_date: '2026-12-10', due_date: '2026-12-17',
    seller: { legal_name: 'Napnix', address: '1 Mall Rd', state: 'Punjab', state_code: '03', bank_details: 'HDFC 123', upi_id: 'n@upi' },
    bill_to: { name: 'Asha', address: '5 GT Road', email: 'a@x.in' },
    lines: [{ description: 'CRM', quantity: 1, rate: 7000, amount: 7000 }],
    subtotal: 7000, cgst: 0, sgst: 0, igst: 0, total: 7000, amount_paid: 0, amount_credited: 0, balance: 7000, ...o,
});

test('no GSTIN: Invoice, no tax text', () => {
    const h = renderInvoiceHtml(base(), { paymentLinkUrl: 'https://rzp.io/i/a' });
    assert.match(h, /<h1[^>]*>Invoice<\/h1>/);
    assert.doesNotMatch(h, /Tax Invoice|CGST|SGST|IGST|Tax \(/);
    assert.match(h, /7,000\.00/); assert.match(h, /rzp\.io/); assert.match(h, /HDFC 123/); assert.match(h, /n@upi/);
});
test('same state: Tax Invoice with CGST and SGST', () => {
    const h = renderInvoiceHtml(base({ is_tax_invoice: true, cgst: 630, sgst: 630, total: 8260 }));
    assert.match(h, /Tax Invoice/); assert.match(h, /CGST/); assert.match(h, /SGST/); assert.doesNotMatch(h, /IGST/);
});
test('other state: IGST only', () => {
    const h = renderInvoiceHtml(base({ is_tax_invoice: true, igst: 1260, total: 8260 }));
    assert.match(h, /IGST/); assert.doesNotMatch(h, /CGST|SGST/);
});
test('two lines both shown; paid shows balance due', () => {
    const h = renderInvoiceHtml(base({
        lines: [{ description: 'Alpha', quantity: 1, rate: 100, amount: 100 }, { description: 'Beta', quantity: 2, rate: 250, amount: 500 }],
        amount_paid: 200, balance: 5800 }));
    for (const x of ['Alpha', 'Beta', '100.00', '500.00', 'Balance due', '5,800.00']) assert.ok(h.includes(x), x);
});
test('values are HTML-escaped', () => {
    const h = renderInvoiceHtml(base({ bill_to: { name: 'A', address: '<script>alert(1)</script>' } }));
    assert.ok(!h.includes('<script>')); assert.ok(h.includes('&lt;script&gt;'));
});
