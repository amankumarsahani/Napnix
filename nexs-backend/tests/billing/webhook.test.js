// AC21 at controller level: an invoice payment never touches tenant access. Fake deps only, no DB.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const calls = { gateway: [], provisioner: 0, tenantUpdate: 0, recordPayment: [] };
let gatewayResult = { receiptId: 1, invoiceId: 2 };
const logs = [];
console.log = console.warn = console.error = (...a) => logs.push(a.join(' '));
const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, '../..', rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
const fakePool = { query: async () => [[]] };
stub('config/database', { pool: fakePool });
stub('services/billing/gateway', {
    handleRazorpayPayment: async (db, input) => { calls.gateway.push({ db, input }); return gatewayResult; },
});
stub('services/razorpay.service', { recordPayment: async (d) => { calls.recordPayment.push(d); }, ensureSubscriptionRecord: async () => 7 });
stub('services/stripe.service', {});
stub('models/tenant.model', {
    update: async () => { calls.tenantUpdate++; },
    findById: async () => ({ id: 3, status: 'suspended', process_status: 'stopped', assigned_port: 3001, db_name: 'nexcrm_a' }),
    updateProcessStatus: async () => {},
});
stub('models/plan.model', { findById: async () => null });
stub('models/user.model', {});
stub('models/client.model', {});
stub('services/provisioner', class { constructor() { calls.provisioner++; } async startProcess() {} });
stub('services/planConfigSync', { pushPlanConfig: async () => {} });
stub('services/metaLeadToAdmin', { ADMIN_SLUG: 'x', saveAdminMetaLead: async () => {} });

const ctrl = require('../../controllers/webhook.controller');
const reset = () => { gatewayResult = { receiptId: 1, invoiceId: 2 }; logs.length = 0; calls.gateway = []; calls.provisioner = 0; calls.tenantUpdate = 0; calls.recordPayment = []; };
const invoiceNotes = { invoice_id: '2', tenant_id: '3', source: 'billing_invoice' };
const pay = (notes) => ({ id: 'pay_X', amount: 300000, created_at: 1765569600, method: 'upi', notes });

test('AC21: payment_link.paid for an invoice does not activate the tenant', async () => {
    reset();
    await ctrl.handlePaymentLinkPaid({ payment: { entity: pay(invoiceNotes) }, payment_link: { entity: { notes: invoiceNotes } } });
    assert.strictEqual(calls.gateway.length, 1);
    assert.strictEqual(calls.gateway[0].db, fakePool);
    assert.strictEqual(calls.gateway[0].input.notes.invoice_id, '2');
    assert.deepStrictEqual([calls.provisioner, calls.tenantUpdate], [0, 0]);
    assert.strictEqual(calls.recordPayment.length, 1);
    assert.strictEqual(calls.recordPayment[0].subscription_id, null);
});

test('AC21: payment.captured for an invoice does not activate the tenant', async () => {
    reset();
    await ctrl.handlePaymentCaptured({ payment: { entity: pay(invoiceNotes) } });
    assert.strictEqual(calls.gateway.length, 1);
    assert.deepStrictEqual([calls.provisioner, calls.tenantUpdate], [0, 0]);
    assert.strictEqual(calls.recordPayment.length, 1);
});

test('invoice payment for a customer with no tenant still posts the receipt', async () => {
    reset();
    await ctrl.handlePaymentLinkPaid({ payment: { entity: pay({ invoice_id: '2' }) }, payment_link: { entity: {} } });
    assert.strictEqual(calls.gateway.length, 1);
    assert.deepStrictEqual([calls.provisioner, calls.tenantUpdate, calls.recordPayment.length], [0, 0, 0]);
});

test('plan self-checkout still activates the tenant and posts to billing', async () => {
    reset();
    await ctrl.handlePaymentCaptured({ payment: { entity: pay({ tenant_id: '3', plan_id: '4' }) } });
    assert.strictEqual(calls.gateway.length, 1);
    assert.strictEqual(calls.tenantUpdate, 1);
    assert.strictEqual(calls.provisioner, 1);
});

test('subscription.charged posts to billing with the subscription tenant', async () => {
    reset();
    await ctrl.handleSubscriptionCharged({
        subscription: { entity: { id: 'sub_1', notes: { tenant_id: '3' } } },
        payment: { entity: pay([]) },
    });
    assert.strictEqual(calls.gateway.length, 1);
    assert.strictEqual(calls.gateway[0].input.notes.tenant_id, '3');
});

test('self-checkout still activates when the gateway posts nothing', async () => {
    reset();
    gatewayResult = null;
    await ctrl.handlePaymentLinkPaid({ payment: { entity: pay({ tenant_id: '3', plan_id: '4' }) }, payment_link: { entity: {} } });
    assert.strictEqual(calls.gateway.length, 1);
    assert.strictEqual(calls.tenantUpdate, 1);
    assert.strictEqual(calls.provisioner, 1);
    assert.strictEqual(calls.recordPayment.length, 1);
});
