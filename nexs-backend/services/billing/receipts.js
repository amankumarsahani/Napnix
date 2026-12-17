const { round2, parseAmount } = require('./money');
const { withTx, BillingError } = require('./db');
const { recompute } = require('./invoices');
const { creditOf } = require('./customers');

const METHOD_ACCOUNT = { upi: 'upi', cash: 'cash', bank_transfer: 'bank', card: 'bank', razorpay: 'bank', other: 'other' };
// expenses.payment_method has no 'razorpay'
const METHOD_PAYMENT = { upi: 'upi', cash: 'cash', bank_transfer: 'bank_transfer', card: 'card', razorpay: 'other', other: 'other' };
const REVENUE_LINES = ['crm_subscription', 'ads_management', 'web_services', 'other'];
const OPEN = ['issued', 'partially_paid'];

const pad = (n) => String(n).padStart(2, '0');
// mysql2 returns DATE as a Date at local midnight, so local getters give back the stored day.
const ymd = (v) => (v == null ? null : typeof v === 'string' ? v.slice(0, 10)
    : `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
    && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

const json = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const audit = (conn, expenseId, userId, before, after) => conn.query(
    "INSERT INTO expense_audit_log (expense_id, action, user_id, snapshot) VALUES (?, 'update', ?, ?)",
    [expenseId, userId ?? null, JSON.stringify({ before, after })]);

async function getReceipt(db, id) {
    const [[row]] = await db.query('SELECT * FROM receipts WHERE id = ?', [id]);
    if (!row) throw new BillingError(404, 'Receipt not found');
    row.amount = round2(Number(row.amount));
    row.received_on = ymd(row.received_on);
    const [allocs] = await db.query(
        `SELECT a.id, a.invoice_id, a.amount, i.number FROM receipt_allocations a JOIN invoices i ON i.id=a.invoice_id
         WHERE a.receipt_id=? ORDER BY a.id`, [id]);
    row.allocations = allocs.map((a) => ({ ...a, amount: round2(Number(a.amount)) }));
    return row;
}

async function findExisting(db, { idempotencyKey, razorpayPaymentId }) {
    for (const [col, v] of [['idempotency_key', idempotencyKey], ['razorpay_payment_id', razorpayPaymentId]]) {
        if (!v) continue;
        const [[row]] = await db.query(`SELECT id FROM receipts WHERE ${col} = ?`, [v]);
        if (row) return row.id;
    }
    return null;
}

async function lockClient(conn, clientId) {
    const [[c]] = await conn.query('SELECT id, name, company, billing_name FROM clients WHERE id = ? FOR UPDATE', [clientId || 0]);
    if (!c) throw new BillingError(400, 'Choose a customer', 'client_id');
    return c;
}

// Locks in id order so two receipts on the same invoices cannot deadlock.
async function lockOpenInvoices(conn, ids, clientId) {
    const [rows] = await conn.query(
        `SELECT id, client_id, status, balance FROM invoices WHERE id IN (?) ORDER BY id FOR UPDATE`, [ids]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of ids) {
        const r = byId.get(id);
        if (!r) throw new BillingError(404, 'Invoice not found');
        if (r.client_id !== clientId) throw new BillingError(400, 'Invoice belongs to another customer', 'allocations');
        if (!OPEN.includes(r.status)) throw new BillingError(409, 'Only an issued, unpaid invoice can take a payment');
        r.balance = round2(Number(r.balance));
    }
    return byId;
}

function normAllocations(list, amount) {
    if (list == null) return [];
    if (!Array.isArray(list)) throw new BillingError(400, 'Allocations must be a list', 'allocations');
    const seen = new Set();
    const out = list.map((a, i) => {
        const invoiceId = Number(a.invoiceId ?? a.invoice_id);
        if (!Number.isInteger(invoiceId) || invoiceId <= 0 || seen.has(invoiceId)) {
            throw new BillingError(400, 'Each allocation needs a different invoice', `allocations.${i}.invoice_id`);
        }
        seen.add(invoiceId);
        const amt = parseAmount(a.amount);
        if (amt == null) throw new BillingError(400, 'Allocation must be a number above 0', `allocations.${i}.amount`);
        return { invoiceId, amount: amt };
    });
    if (round2(out.reduce((s, a) => s + a.amount, 0)) > amount) {
        throw new BillingError(400, 'Allocations are more than the payment', 'allocations');
    }
    return out;
}

async function depositCategory(conn, invoiceIds, revenueLine) {
    if (!invoiceIds.length) return revenueLine === 'crm_subscription' ? 'Subscription Revenue' : 'Client Payment';
    const [[r]] = await conn.query(
        `SELECT COUNT(*) AS n, SUM(revenue_line='crm_subscription') AS subs FROM invoice_items WHERE invoice_id IN (?)`, [invoiceIds]);
    return Number(r.n) > 0 && Number(r.subs) === Number(r.n) ? 'Subscription Revenue' : 'Client Payment';
}

async function recordIn(conn, input, userId) {
    const existing = await findExisting(conn, input);
    if (existing) return existing;
    const client = await lockClient(conn, input.clientId);
    if (!isDate(input.receivedOn)) throw new BillingError(400, 'Enter a valid date', 'received_on');
    const amount = parseAmount(input.amount);
    if (amount == null) throw new BillingError(400, 'Amount must be a number above 0', 'amount');
    if (!METHOD_ACCOUNT[input.method]) throw new BillingError(400, 'Unknown payment method', 'method');
    const revenueLine = input.revenueLine ?? null;
    if (revenueLine != null && !REVENUE_LINES.includes(revenueLine)) throw new BillingError(400, 'Unknown revenue line', 'revenue_line');
    const allocations = normAllocations(input.allocations, amount);
    const isLegacy = !!input.isLegacy;
    if (isLegacy && allocations.length) throw new BillingError(400, 'A linked old deposit cannot pay invoices', 'allocations');
    const feeRaw = input.fee?.amount;
    const fee = feeRaw == null || Number(feeRaw) === 0 ? 0 : parseAmount(feeRaw);
    if (fee == null) throw new BillingError(400, 'Fee must be a number', 'fee');
    if (input.fee?.date != null && !isDate(input.fee.date)) throw new BillingError(400, 'Enter a valid date', 'fee.date');

    let legacy = null;
    if (input.legacyExpenseId != null) {
        [[legacy]] = await conn.query('SELECT * FROM expenses WHERE id = ? FOR UPDATE', [input.legacyExpenseId]);
        if (!legacy || legacy.deleted_at || legacy.type !== 'deposit') throw new BillingError(404, 'Deposit not found');
        if (legacy.source_type) throw new BillingError(409, 'Deposit is already linked');
        if (legacy.client_id != null && legacy.client_id !== client.id) {
            throw new BillingError(400, 'Deposit belongs to another customer', 'client_id');
        }
        if (round2(Number(legacy.amount)) !== amount) throw new BillingError(400, 'Amount must match the deposit', 'amount');
    }

    const ids = allocations.map((a) => a.invoiceId).sort((a, b) => a - b);
    if (ids.length) {
        const invoices = await lockOpenInvoices(conn, ids, client.id);
        for (const a of allocations) {
            if (a.amount > invoices.get(a.invoiceId).balance) {
                throw new BillingError(400, 'Allocation is more than the invoice balance', 'allocations');
            }
        }
    }

    const reference = input.reference ? String(input.reference).trim() : null;
    const [r] = await conn.query(
        `INSERT INTO receipts (client_id, received_on, amount, method, reference, razorpay_payment_id, idempotency_key,
         is_legacy, revenue_line, notes, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [client.id, input.receivedOn, amount, input.method, reference || null, input.razorpayPaymentId || null,
            input.idempotencyKey || null, isLegacy ? 1 : 0, revenueLine, input.notes ?? null, userId ?? null]);
    const id = r.insertId;
    for (const a of allocations) {
        await conn.query('INSERT INTO receipt_allocations (receipt_id, invoice_id, amount) VALUES (?,?,?)', [id, a.invoiceId, a.amount]);
    }
    for (const invId of ids) await recompute(conn, invId);

    if (legacy) {
        await conn.query("UPDATE expenses SET source_type='receipt', source_id=?, client_id=? WHERE id=?", [id, client.id, legacy.id]);
        // The trail also tells voidReceipt which client_id to put back.
        await audit(conn, legacy.id, userId, { client_id: legacy.client_id, source_type: null, source_id: null },
            { client_id: client.id, source_type: 'receipt', source_id: id });
    } else {
        await conn.query(
            `INSERT INTO expenses (type, date, amount, category, description, vendor, payment_method, account, status,
             client_id, source_type, source_id, reference, created_by) VALUES ('deposit',?,?,?,?,?,?,?, 'approved',?, 'receipt',?,?,?)`,
            [input.receivedOn, amount, await depositCategory(conn, ids, revenueLine),
                reference ? `Payment ${reference}` : 'Payment received',
                client.billing_name || client.company || client.name, METHOD_PAYMENT[input.method],
                METHOD_ACCOUNT[input.method], client.id, id, reference || null, userId ?? null]);
    }
    if (fee > 0) {
        await conn.query(
            `INSERT INTO expenses (type, date, amount, category, description, vendor, payment_method, account, status,
             source_type, source_id, created_by)
             VALUES ('expense',?,?, 'Banking & Finance', 'Razorpay fee', 'Razorpay', 'other', 'bank', 'approved', 'receipt',?,?)`,
            [input.fee.date || input.receivedOn, fee, id, userId ?? null]);
    }
    return id;
}

async function record(db, input, userId) {
    try {
        const id = await withTx(db, (conn) => recordIn(conn, input, userId));
        return getReceipt(db, id);
    } catch (e) {
        // A concurrent duplicate lost the race on the unique key: hand back the winner.
        if (e.code === 'ER_DUP_ENTRY') {
            const id = await findExisting(db, input);
            if (id) return getReceipt(db, id);
        }
        throw e;
    }
}

const voidReceipt = (db, id, userId) => withTx(db, async (conn) => {
    const [[head]] = await conn.query('SELECT client_id FROM receipts WHERE id = ?', [id]);
    if (!head) throw new BillingError(404, 'Receipt not found');
    await lockClient(conn, head.client_id);
    const [[row]] = await conn.query('SELECT * FROM receipts WHERE id = ? FOR UPDATE', [id]);
    if (row.voided_at) throw new BillingError(409, 'Receipt is already void');
    const [allocs] = await conn.query('SELECT invoice_id FROM receipt_allocations WHERE receipt_id=? ORDER BY invoice_id', [id]);
    const ids = allocs.map((a) => a.invoice_id);
    if (ids.length) await conn.query('SELECT id FROM invoices WHERE id IN (?) ORDER BY id FOR UPDATE', [ids]);
    await conn.query('UPDATE receipts SET voided_at=NOW() WHERE id=?', [id]);
    if (row.is_legacy) {
        // The old deposit was real money entered before billing: unlink it, never delete it.
        const [[dep]] = await conn.query(
            "SELECT id, client_id FROM expenses WHERE source_type='receipt' AND source_id=? AND type='deposit' FOR UPDATE", [id]);
        if (dep) {
            const [[link]] = await conn.query(
                `SELECT snapshot FROM expense_audit_log WHERE expense_id=? AND action='update'
                 AND JSON_EXTRACT(snapshot, '$.after.source_id') = ? ORDER BY id DESC LIMIT 1`, [dep.id, id]);
            const before = link ? json(link.snapshot).before.client_id : dep.client_id;
            await conn.query('UPDATE expenses SET source_type=NULL, source_id=NULL, client_id=? WHERE id=?', [before, dep.id]);
            await audit(conn, dep.id, userId, { client_id: dep.client_id, source_type: 'receipt', source_id: id },
                { client_id: before, source_type: null, source_id: null });
        }
    }
    await conn.query(
        "UPDATE expenses SET deleted_at=NOW(), deleted_by=? WHERE source_type='receipt' AND source_id=? AND deleted_at IS NULL",
        [userId ?? null, id]);
    for (const invId of ids) await recompute(conn, invId);
    return getReceipt(conn, id);
});

const allocateCredit = (db, { receiptId, invoiceId, amount }) => withTx(db, async (conn) => {
    const amt = parseAmount(amount);
    if (amt == null) throw new BillingError(400, 'Amount must be a number above 0', 'amount');
    const [[head]] = await conn.query('SELECT client_id FROM receipts WHERE id = ?', [receiptId]);
    if (!head) throw new BillingError(404, 'Receipt not found');
    await lockClient(conn, head.client_id);
    const [[r]] = await conn.query('SELECT * FROM receipts WHERE id = ? FOR UPDATE', [receiptId]);
    if (r.voided_at || r.is_legacy) throw new BillingError(409, 'This receipt has no credit to use');
    const inv = (await lockOpenInvoices(conn, [Number(invoiceId)], r.client_id)).get(Number(invoiceId));
    if (amt > inv.balance) throw new BillingError(400, 'Amount is more than the invoice balance', 'amount');
    const [[used]] = await conn.query('SELECT COALESCE(SUM(amount),0) AS s FROM receipt_allocations WHERE receipt_id=?', [receiptId]);
    const left = Math.min(round2(Number(r.amount) - Number(used.s)), await creditOf(conn, r.client_id));
    if (amt > left) throw new BillingError(400, 'Amount is more than the customer credit', 'amount');
    await conn.query(
        'INSERT INTO receipt_allocations (receipt_id, invoice_id, amount) VALUES (?,?,?) ON DUPLICATE KEY UPDATE amount = amount + VALUES(amount)',
        [receiptId, inv.id, amt]);
    await recompute(conn, inv.id);
    return getReceipt(conn, receiptId);
});

module.exports = { record, recordIn, voidReceipt, allocateCredit, getReceipt, METHOD_ACCOUNT };
