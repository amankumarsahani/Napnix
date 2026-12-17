const { round2, parseAmount, computeTotals, invoiceStatus, periodFor, addDays } = require('./money');
const { withTx, BillingError } = require('./db');
const { nextNumber } = require('./numbering');
const { loadSettings } = require('./settings');
const { today: istToday } = require('../../utils/businessClock');

const REVENUE_LINES = ['crm_subscription', 'ads_management', 'web_services', 'other'];
const REQUIRED_SETTINGS = ['legal_name', 'address', 'state', 'state_code', 'pan', 'bank_details', 'upi_id'];
const MONEY = ['subtotal', 'cgst', 'sgst', 'igst', 'total', 'amount_paid', 'amount_credited', 'balance'];
const DATES = ['invoice_date', 'due_date', 'period_start', 'period_end'];

const pad = (n) => String(n).padStart(2, '0');
// mysql2 returns DATE as a Date at local midnight, so local getters give back the stored day.
const ymd = (v) => (v == null ? null : typeof v === 'string' ? v.slice(0, 10)
    : `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
    && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const num = (row, keys) => { for (const k of keys) row[k] = round2(Number(row[k] || 0)); return row; };
const json = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

function normLines(lines, defaultTaxRate) {
    if (!Array.isArray(lines) || !lines.length) throw new BillingError(400, 'Add at least one line', 'lines');
    return lines.map((l, i) => {
        const field = (k) => `lines.${i}.${k}`;
        const description = String(l.description ?? '').trim();
        if (!description || description.length > 500) throw new BillingError(400, 'Description is required, up to 500 characters', field('description'));
        const revenue_line = l.revenueLine ?? l.revenue_line ?? 'other';
        if (!REVENUE_LINES.includes(revenue_line)) throw new BillingError(400, 'Unknown revenue line', field('revenue_line'));
        const quantity = parseAmount(l.quantity ?? 1);
        if (quantity == null) throw new BillingError(400, 'Quantity must be a number above 0', field('quantity'));
        const rate = parseAmount(l.rate);
        if (rate == null) throw new BillingError(400, 'Rate must be a number above 0', field('rate'));
        const tr = l.taxRate ?? l.tax_rate;
        const tax_rate = tr == null || tr === '' ? defaultTaxRate : Number(tr);
        if (!Number.isFinite(tax_rate) || tax_rate < 0 || tax_rate > 100 || (typeof tr === 'string' && !/^\d+(\.\d+)?$/.test(tr.trim()))) {
            throw new BillingError(400, 'Tax rate must be 0-100', field('tax_rate'));
        }
        return { description, revenue_line, quantity, rate, tax_rate, amount: round2(quantity * rate) };
    });
}

// Insert (id null) or rewrite a draft inside the caller's transaction.
async function writeDraft(conn, id, input, userId) {
    const [[client]] = await conn.query('SELECT id, tenant_id FROM clients WHERE id = ?', [input.clientId || 0]);
    if (!client) throw new BillingError(400, 'Choose a customer', 'client_id');
    for (const [k, field] of [['invoiceDate', 'invoice_date'], ['dueDate', 'due_date']]) {
        if (!isDate(input[k])) throw new BillingError(400, 'Enter a valid date', field);
    }
    if (input.dueDate < input.invoiceDate) throw new BillingError(400, 'Due date is before the invoice date', 'due_date');
    for (const [k, field] of [['periodStart', 'period_start'], ['periodEnd', 'period_end']]) {
        if (input[k] != null && !isDate(input[k])) throw new BillingError(400, 'Enter a valid date', field);
    }
    const settings = await loadSettings(conn);
    const lines = normLines(input.lines, settings.default_tax_rate);
    const subtotal = round2(lines.reduce((s, l) => s + l.amount, 0));
    const tenantId = input.tenantId !== undefined ? input.tenantId : client.tenant_id;
    const head = [client.id, tenantId ?? null, input.invoiceDate, input.dueDate, input.periodStart ?? null,
        input.periodEnd ?? null, input.notes ?? null, subtotal, subtotal];
    if (id == null) {
        const [r] = await conn.query(
            `INSERT INTO invoices (client_id, tenant_id, invoice_date, due_date, period_start, period_end, notes, subtotal, total,
             recurring_charge_id, created_by, status) VALUES (?,?,?,?,?,?,?,?,?,?,?, 'draft')`,
            [...head, input.recurringChargeId ?? null, userId ?? null]);
        id = r.insertId;
    } else {
        await conn.query(
            `UPDATE invoices SET client_id=?, tenant_id=?, invoice_date=?, due_date=?, period_start=?, period_end=?, notes=?,
             subtotal=?, total=? WHERE id=?`, [...head, id]);
        await conn.query('DELETE FROM invoice_items WHERE invoice_id=?', [id]);
    }
    for (const [i, l] of lines.entries()) {
        await conn.query(
            `INSERT INTO invoice_items (invoice_id, sort, description, revenue_line, quantity, rate, amount, tax_rate)
             VALUES (?,?,?,?,?,?,?,?)`, [id, i, l.description, l.revenue_line, l.quantity, l.rate, l.amount, l.tax_rate]);
    }
    return id;
}

async function lockInvoice(conn, id) {
    const [[row]] = await conn.query('SELECT * FROM invoices WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw new BillingError(404, 'Invoice not found');
    return row;
}
async function lockDraft(conn, id) {
    const row = await lockInvoice(conn, id);
    if (row.status !== 'draft') throw new BillingError(409, 'Only a draft can be changed');
    return row;
}

const createDraft = (db, input, userId) => withTx(db, (conn) => writeDraft(conn, null, input, userId));
const updateDraft = (db, id, input) => withTx(db, async (conn) => {
    await lockDraft(conn, id);
    await writeDraft(conn, id, input, null);
    return id;
});
const deleteDraft = (db, id) => withTx(db, async (conn) => {
    await lockDraft(conn, id);
    await conn.query('DELETE FROM invoices WHERE id=?', [id]);
});

// gate=false (auto-invoice for money already received) issues even with incomplete settings.
async function issueIn(conn, id, userId, { gate = true } = {}) {
    const row = await lockInvoice(conn, id);
    if (row.status !== 'draft') throw new BillingError(409, 'Only a draft can be issued');
    const s = await loadSettings(conn);
    if (gate && REQUIRED_SETTINGS.some((k) => !s[k])) {
        throw new BillingError(409, 'Billing settings incomplete', undefined, { settings_url: '/billing/settings' });
    }
    const [[c]] = await conn.query('SELECT * FROM clients WHERE id = ?', [row.client_id]);
    // computeTotals would read two missing state codes as the same state
    if (gate && s.gstin && !c.state_code) throw new BillingError(400, 'Customer state code is needed for a tax invoice', 'state_code');
    const [items] = await conn.query('SELECT * FROM invoice_items WHERE invoice_id=? ORDER BY sort, id', [id]);
    const gst = !!s.gstin;
    const t = computeTotals(
        items.map((i) => ({ quantity: i.quantity, rate: i.rate, taxRate: gst ? Number(i.tax_rate) : 0 })),
        { gstin: s.gstin, sellerStateCode: s.state_code, buyerStateCode: c.state_code || null });
    for (const [n, i] of items.entries()) {
        const l = t.lines[n];
        await conn.query('UPDATE invoice_items SET amount=?, tax_rate=?, cgst=?, sgst=?, igst=? WHERE id=?',
            [l.amount, gst ? i.tax_rate : 0, l.cgst, l.sgst, l.igst, i.id]);
    }
    const number = await nextNumber(conn, 'invoice', ymd(row.invoice_date), s.invoice_prefix);
    const seller = { legal_name: s.legal_name, address: s.address, state: s.state, state_code: s.state_code,
        pan: s.pan, gstin: s.gstin, bank_details: s.bank_details, upi_id: s.upi_id };
    const billTo = { name: c.billing_name || c.company || c.name, email: c.email, phone: c.phone,
        address: c.billing_address, state: c.state, state_code: c.state_code, gstin: c.gstin };
    await conn.query(
        `UPDATE invoices SET number=?, status='issued', is_tax_invoice=?, seller=?, bill_to=?, subtotal=?, cgst=?, sgst=?,
         igst=?, total=?, amount_paid=0, amount_credited=0, balance=? WHERE id=?`,
        [number, t.isTaxInvoice ? 1 : 0, JSON.stringify(seller), JSON.stringify(billTo), t.subtotal, t.cgst, t.sgst,
            t.igst, t.total, t.total, id]);
    return getInvoice(conn, id);
}

const issue = (db, id, userId) => withTx(db, (conn) => issueIn(conn, id, userId));

async function recompute(conn, invoiceId) {
    const [[r]] = await conn.query(
        `SELECT i.status, i.total,
            (SELECT COALESCE(SUM(a.amount),0) FROM receipt_allocations a JOIN receipts rc ON rc.id=a.receipt_id
             WHERE a.invoice_id=i.id AND rc.voided_at IS NULL) AS paid,
            (SELECT COALESCE(SUM(cn.total),0) FROM credit_notes cn WHERE cn.invoice_id=i.id) AS credited
         FROM invoices i WHERE i.id=? FOR UPDATE`, [invoiceId]);
    if (!r) throw new BillingError(404, 'Invoice not found');
    const total = round2(Number(r.total)), paid = round2(Number(r.paid)), credited = round2(Number(r.credited));
    const status = invoiceStatus({ status: r.status, total, paid, credited });
    const balance = status === 'void' ? 0 : round2(total - paid - credited);
    await conn.query('UPDATE invoices SET amount_paid=?, amount_credited=?, balance=?, status=? WHERE id=?',
        [paid, credited, balance, status, invoiceId]);
    return { status, balance, amount_paid: paid, amount_credited: credited };
}

const voidInvoice = (db, id, reason, userId) => withTx(db, async (conn) => {
    const row = await lockInvoice(conn, id);
    if (row.status === 'draft') throw new BillingError(409, 'Delete the draft instead');
    if (row.status === 'void') throw new BillingError(409, 'Invoice is already void');
    const why = String(reason ?? '').trim();
    if (!why || why.length > 500) throw new BillingError(400, 'Give a reason, up to 500 characters', 'reason');
    const [[used]] = await conn.query(
        `SELECT (SELECT COUNT(*) FROM receipt_allocations a JOIN receipts rc ON rc.id=a.receipt_id
                 WHERE a.invoice_id=? AND rc.voided_at IS NULL) AS allocs,
                (SELECT COUNT(*) FROM credit_notes WHERE invoice_id=?) AS notes`, [id, id]);
    if (Number(used.allocs) || Number(used.notes)) {
        throw new BillingError(409, 'Invoice has payments or credit notes. Void those first');
    }
    await conn.query("UPDATE invoices SET status='void', balance=0, voided_at=NOW(), void_reason=? WHERE id=?", [why, id]);
    return getInvoice(conn, id);
});

// amount is tax-inclusive; on a tax invoice the tax is split in the invoice's own proportions.
const createCreditNote = (db, invoiceId, { date, amount, reason } = {}, userId) => withTx(db, async (conn) => {
    const row = await lockInvoice(conn, invoiceId);
    if (!['issued', 'partially_paid', 'paid'].includes(row.status)) throw new BillingError(409, 'Credit notes need an issued invoice');
    if (!isDate(date)) throw new BillingError(400, 'Enter a valid date', 'date');
    const amt = parseAmount(amount);
    if (amt == null) throw new BillingError(400, 'Amount must be a number above 0', 'amount');
    if (amt > round2(Number(row.balance))) throw new BillingError(400, 'Amount is more than the invoice balance', 'amount');
    const total = Number(row.total);
    const share = (k) => (row.is_tax_invoice && total > 0 ? round2(amt * Number(row[k]) / total) : 0);
    const cgst = share('cgst'), sgst = share('sgst'), igst = share('igst');
    const taxable = round2(amt - cgst - sgst - igst);
    const s = await loadSettings(conn);
    const number = await nextNumber(conn, 'credit_note', date, s.invoice_prefix);
    const [r] = await conn.query(
        `INSERT INTO credit_notes (number, invoice_id, client_id, note_date, reason, taxable, cgst, sgst, igst, total, created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [number, invoiceId, row.client_id, date, reason ?? null, taxable, cgst, sgst, igst, amt, userId ?? null]);
    await recompute(conn, invoiceId);
    return r.insertId;
});

async function getInvoice(db, id) {
    const [[row]] = await db.query('SELECT * FROM invoices WHERE id = ?', [id]);
    if (!row) throw new BillingError(404, 'Invoice not found');
    num(row, MONEY);
    row.payment_link_amount = row.payment_link_amount == null ? null : round2(Number(row.payment_link_amount));
    for (const k of DATES) row[k] = ymd(row[k]);
    row.seller = json(row.seller);
    row.bill_to = json(row.bill_to);
    const [lines] = await db.query('SELECT * FROM invoice_items WHERE invoice_id=? ORDER BY sort, id', [id]);
    row.lines = lines.map((l) => num(l, ['quantity', 'rate', 'amount', 'tax_rate', 'cgst', 'sgst', 'igst']));
    const [allocations] = await db.query(
        `SELECT a.id, a.receipt_id, a.amount, rc.received_on, rc.method, rc.reference FROM receipt_allocations a
         JOIN receipts rc ON rc.id=a.receipt_id WHERE a.invoice_id=? AND rc.voided_at IS NULL ORDER BY rc.received_on, a.id`, [id]);
    row.allocations = allocations.map((a) => ({ ...num(a, ['amount']), received_on: ymd(a.received_on) }));
    const [notes] = await db.query('SELECT * FROM credit_notes WHERE invoice_id=? ORDER BY note_date, id', [id]);
    row.credit_notes = notes.map((n) => ({ ...num(n, ['taxable', 'cgst', 'sgst', 'igst', 'total']), note_date: ymd(n.note_date) }));
    row.overdue = row.balance > 0 && !!row.due_date && row.due_date < istToday();
    return row;
}

// Worker draft for one charge period. The caller advances next_invoice_date.
async function createDraftFromCharge(db, charge, today) {
    const s = await loadSettings(db);
    const p = periodFor(ymd(charge.next_invoice_date), charge.cycle, charge.timing, charge.anchor_day);
    // db may be a pool (own tx) or a connection already inside the worker's tx
    const make = db.getConnection ? createDraft : (conn, input, uid) => writeDraft(conn, null, input, uid);
    try {
        return await make(db, {
            clientId: charge.client_id, tenantId: charge.tenant_id ?? null, recurringChargeId: charge.id,
            invoiceDate: today, dueDate: addDays(today, s.default_due_days), periodStart: p.start, periodEnd: p.end,
            lines: [{ description: charge.description, revenueLine: charge.revenue_line, quantity: 1, rate: charge.amount }],
        }, null);
    } catch (e) {
        if (e.code === 'ER_DUP_ENTRY') return null;
        throw e;
    }
}

// Money already received: create and issue in the caller's transaction, never blocked by the settings gate.
async function autoInvoiceForPayment(conn, { tenantId, clientId, amount, date, description, revenueLine = 'crm_subscription' }) {
    const id = await writeDraft(conn, null, {
        clientId, tenantId, invoiceDate: date, dueDate: date,
        lines: [{ description, revenueLine, quantity: 1, rate: amount }],
    }, null);
    await issueIn(conn, id, null, { gate: false });
    return id;
}

module.exports = {
    createDraft, updateDraft, deleteDraft, issue, voidInvoice, createCreditNote, recompute, getInvoice,
    createDraftFromCharge, autoInvoiceForPayment,
};
