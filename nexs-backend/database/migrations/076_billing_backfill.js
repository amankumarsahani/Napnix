// Billing backfill (spec: admin-billing.md, "Migration 076"). Idempotent.
const { today } = require('../../utils/businessClock');
const { addCycle } = require('../../services/billing/money');
const { ensureForTenant } = require('../../services/billing/customers');

module.exports = async function (connection) {
    // 1. A client per tenant
    const [tenants] = await connection.query(
        `SELECT t.*, p.name AS plan_name, p.price_monthly FROM tenants t LEFT JOIN plans p ON p.id = t.plan_id`);
    const first = addCycle(today().slice(0, 8) + '01', 'monthly', 1);
    for (const t of tenants) {
        const clientId = await ensureForTenant(connection, t);
        // 2. Inactive monthly charge for active tenants, once per tenant
        if (t.status !== 'active') continue;
        const [[has]] = await connection.query('SELECT id FROM recurring_charges WHERE tenant_id = ? LIMIT 1', [t.id]);
        if (has) continue;
        await connection.query(
            `INSERT INTO recurring_charges (client_id, tenant_id, description, revenue_line, amount, cycle, timing, anchor_day, next_invoice_date, active)
             VALUES (?,?,?,'crm_subscription',?,'monthly','advance',1,?,0)`,
            [clientId, t.id, `${t.plan_name || 'CRM'} subscription`, t.price_monthly || 0, first]);
    }
    // 3. Grants are capital, not income
    await connection.query(
        "UPDATE expenses SET type='capital', category='Capital In' WHERE type='deposit' AND category='Grant / Investment'");
    // 4. The two Verma invoices were paid by UPI
    await connection.query(
        `UPDATE payments SET status='success', payment_method='upi',
            notes=JSON_SET(COALESCE(notes,'{}'), '$.settled_note', 'Paid by UPI; counted via linked Finance deposit')
         WHERE invoice_number IN ('INV-T61-202606-841238','INV-T61-202604-644049') AND status='pending'`);
};
