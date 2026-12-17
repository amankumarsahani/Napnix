// Razorpay payments into billing: every captured rupee becomes a receipt (spec: "Other Razorpay money").
const { round2, addCycle } = require('./money');
const { withTx, BillingError } = require('./db');
const { recordIn } = require('./receipts');
const { autoInvoiceForPayment } = require('./invoices');
const { ensureForTenant } = require('./customers');
const { today } = require('../../utils/businessClock');

const OPEN = ['issued', 'partially_paid'];
const toId = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

async function existing(db, paymentId) {
    const [[r]] = await db.query(
        `SELECT r.id, (SELECT a.invoice_id FROM receipt_allocations a WHERE a.receipt_id=r.id ORDER BY a.id LIMIT 1) AS invoice_id
         FROM receipts r WHERE r.razorpay_payment_id = ?`, [paymentId]);
    return r ? { receiptId: r.id, invoiceId: r.invoice_id ?? null } : null;
}

const lockClient = (conn, id) => conn.query('SELECT id FROM clients WHERE id = ? FOR UPDATE', [id]);

// Client lock first, then invoice: the same order receipts.recordIn uses, so no deadlock with manual receipts.
async function payInvoice(conn, invoiceId, clientId, base) {
    await lockClient(conn, clientId);
    const found = await existing(conn, base.razorpayPaymentId);
    if (found) return found.receiptId;
    const [[i]] = await conn.query('SELECT status, balance FROM invoices WHERE id = ? FOR UPDATE', [invoiceId]);
    // A paid or void invoice leaves the whole payment as customer credit.
    const amount = OPEN.includes(i.status) ? Math.min(base.amount, round2(Number(i.balance))) : 0;
    return recordIn(conn, { ...base, clientId, allocations: amount > 0 ? [{ invoiceId, amount }] : [] }, null);
}

async function payTenant(conn, tenant, notes, base) {
    const clientId = await ensureForTenant(conn, tenant);
    await lockClient(conn, clientId);
    // Re-check under the client lock: a duplicate delivery that waited here sees the winner's receipt.
    const found = await existing(conn, base.razorpayPaymentId);
    if (found) return found;
    const cycle = notes.billing_cycle || 'monthly';
    const [[plan]] = await conn.query('SELECT name FROM plans WHERE id = ?', [toId(notes.plan_id) || tenant.plan_id || 0]);
    const invoiceId = await autoInvoiceForPayment(conn, {
        tenantId: tenant.id, clientId, amount: base.amount, date: base.receivedOn,
        description: `Napnix CRM ${plan ? `${plan.name} plan` : 'subscription'}, ${cycle}`, revenueLine: 'crm_subscription',
    });
    const [[charge]] = await conn.query(
        `SELECT id, cycle, anchor_day, DATE_FORMAT(next_invoice_date, '%Y-%m-%d') AS next FROM recurring_charges
         WHERE tenant_id = ? AND active = 1 AND revenue_line = 'crm_subscription' ORDER BY id LIMIT 1 FOR UPDATE`, [tenant.id]);
    if (charge) {
        // Paid ahead through Razorpay: skip the period so the worker does not bill it again.
        await conn.query('UPDATE recurring_charges SET next_invoice_date = ? WHERE id = ?',
            [addCycle(charge.next, charge.cycle, charge.anchor_day), charge.id]);
    }
    const [[inv]] = await conn.query('SELECT balance FROM invoices WHERE id = ?', [invoiceId]);
    const amount = Math.min(base.amount, round2(Number(inv.balance)));
    const receiptId = await recordIn(conn, { ...base, clientId, allocations: [{ invoiceId, amount }] }, null);
    return { receiptId, invoiceId };
}

/**
 * Posts a successful Razorpay payment to billing. Idempotent on payment.id.
 * Returns { receiptId, invoiceId }, or null when the payment is not ours to post.
 * Bad payment data (BillingError < 500) is logged and gives null. DB errors propagate so Razorpay retries.
 */
async function handleRazorpayPayment(db, { payment, notes = {} }) {
    const invoiceId = toId(notes.invoice_id);
    const tenantId = toId(notes.tenant_id);
    if (!payment?.id || (!invoiceId && !tenantId)) return null;

    const found = await existing(db, payment.id);
    if (found) return { ...found, invoiceId: invoiceId ?? found.invoiceId };

    const receivedOn = payment.created_at ? today(new Date(payment.created_at * 1000)) : today();
    const base = {
        receivedOn, amount: round2(Number(payment.amount) / 100), method: 'razorpay',
        reference: payment.id, razorpayPaymentId: payment.id,
        // Razorpay's fee already includes its GST (the tax field is a part of fee).
        fee: Number(payment.fee) > 0 ? { amount: round2(Number(payment.fee) / 100), date: receivedOn } : undefined,
    };

    try {
        if (invoiceId) {
            const [[i]] = await db.query('SELECT client_id FROM invoices WHERE id = ?', [invoiceId]);
            if (!i) { console.warn(`[Billing] Razorpay ${payment.id}: invoice ${invoiceId} not found`); return null; }
            const receiptId = await withTx(db, (conn) => payInvoice(conn, invoiceId, i.client_id, base));
            return { receiptId, invoiceId };
        }
        const [[tenant]] = await db.query('SELECT * FROM tenants WHERE id = ?', [tenantId]);
        if (!tenant) { console.warn(`[Billing] Razorpay ${payment.id}: tenant ${tenantId} not found`); return null; }
        return await withTx(db, (conn) => payTenant(conn, tenant, notes, base));
    } catch (e) {
        // A concurrent duplicate won on the unique key; its whole transaction (invoice too) rolled back here.
        if (e.code === 'ER_DUP_ENTRY') {
            const winner = await existing(db, payment.id);
            if (winner) return { ...winner, invoiceId: invoiceId ?? winner.invoiceId };
        }
        // Bad payment data never gets better on retry: log it, and let the webhook still activate the tenant.
        if (e instanceof BillingError && e.status < 500) {
            console.error(`[Billing] Razorpay ${payment.id} not posted: ${e.message}`);
            return null;
        }
        throw e;
    }
}

module.exports = { handleRazorpayPayment };
