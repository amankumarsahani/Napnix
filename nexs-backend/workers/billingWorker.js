/**
 * Billing worker: once per IST day, drafts invoices for due recurring charges
 * and sends one reminder to customers whose invoices are 3+ days overdue.
 * Drafts are never issued or sent here.
 */
const { withTx } = require('../services/billing/db');
const { createDraftFromCharge } = require('../services/billing/invoices');
const { loadSettings } = require('../services/billing/settings');
const { addCycle, addDays } = require('../services/billing/money');

const REMINDER_AFTER_DAYS = 3;
const pad = (n) => String(n).padStart(2, '0');
// mysql2 returns DATE as a Date at local midnight
const ymd = (v) => (typeof v === 'string' ? v.slice(0, 10) : `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`);

async function draftDueCharges({ pool, today }) {
    const day = today();
    const [due] = await pool.query('SELECT id, client_id FROM recurring_charges WHERE active = 1 AND next_invoice_date <= ?', [day]);
    let drafts = 0;
    let failed = 0;
    for (const { id, client_id } of due) {
        try {
            drafts += await withTx(pool, async (conn) => {
                // lock order client -> charge -> invoice, same as gateway.payTenant and receipts.recordIn
                await conn.query('SELECT id FROM clients WHERE id = ? FOR UPDATE', [client_id]);
                const [[c]] = await conn.query('SELECT * FROM recurring_charges WHERE id = ? FOR UPDATE', [id]);
                if (!c || c.client_id !== client_id || !c.active || ymd(c.next_invoice_date) > day) return 0;
                const draftId = await createDraftFromCharge(conn, c, day);
                // advance even when the period was already drafted, so the worker never loops;
                // a charge several cycles behind catches up one period per run
                await conn.query('UPDATE recurring_charges SET next_invoice_date = ? WHERE id = ?',
                    [addCycle(ymd(c.next_invoice_date), c.cycle, c.anchor_day), id]);
                return draftId ? 1 : 0;
            });
        } catch (e) {
            failed++;
            console.error(`[BillingWorker] charge ${id} failed:`, e.message);
        }
    }
    return { drafts, failed };
}

async function sendReminders({ pool, today, delivery }) {
    if (!(await loadSettings(pool)).auto_reminder) return { reminders: 0, failed: 0 };
    const cutoff = addDays(today(), -REMINDER_AFTER_DAYS);
    const [rows] = await pool.query(
        `SELECT DISTINCT client_id FROM invoices
         WHERE status IN ('issued','partially_paid') AND balance > 0 AND reminder_sent_at IS NULL AND due_date <= ?`, [cutoff]);
    let reminders = 0;
    let failed = 0;
    for (const { client_id } of rows) {
        try {
            const r = await delivery.sendReminder({ pool }, client_id);
            if (r.sent) reminders++;
            // no email is a data gap, not an outage: retrying every 15 min would never succeed
            else if (r.error === 'Customer has no email') console.warn(`[BillingWorker] reminder for client ${client_id} skipped: no email`);
            else if (r.error) {
                failed++;
                console.error(`[BillingWorker] reminder for client ${client_id}: ${r.error}`);
            }
        } catch (e) {
            failed++;
            console.error(`[BillingWorker] reminder for client ${client_id} failed:`, e.message);
        }
    }
    return { reminders, failed };
}

async function runOnce(deps) {
    const d = await draftDueCharges(deps);
    const r = await sendReminders(deps);
    return { drafts: d.drafts, reminders: r.reminders, failed: d.failed + r.failed };
}

let isRunning = false;
let lastRunDateKey = null;
let retryAfter = 0;
const RETRY_MS = 15 * 60 * 1000;

function start(intervalMs = 60000) {
    const { pool } = require('../config/database');
    const { today } = require('../utils/businessClock');
    const delivery = require('../services/billing/delivery');
    const deps = { pool, today, delivery: { sendReminder: (_d, clientId) => delivery.sendReminder(delivery.defaultDeps(), clientId) } };
    const tick = async () => {
        const key = today();
        if (isRunning || lastRunDateKey === key || Date.now() < retryAfter) return;
        isRunning = true;
        try {
            const r = await runOnce(deps);
            // a failure waits 15 min, not a whole day and not a log line every minute
            if (r.failed === 0) lastRunDateKey = key;
            else retryAfter = Date.now() + RETRY_MS;
            if (r.drafts || r.reminders) console.log(`[BillingWorker] drafts=${r.drafts} reminders=${r.reminders}`);
        } catch (e) {
            console.error('[BillingWorker] Tick failed:', e.message);
        } finally {
            isRunning = false;
        }
    };
    tick();
    setInterval(tick, intervalMs);
    console.log('[BillingWorker] Started');
}

module.exports = { runOnce, start };
