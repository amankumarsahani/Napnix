// /api/billing HTTP surface: validate input, call the billing services, return JSON.
const { pool } = require('../config/database');
const { BillingError } = require('../services/billing/db');
const { round2, parseAmount, fyOf, fyRange } = require('../services/billing/money');
const settings = require('../services/billing/settings');
const invoices = require('../services/billing/invoices');
const receipts = require('../services/billing/receipts');
const customers = require('../services/billing/customers');
const delivery = require('../services/billing/delivery');
const reports = require('../services/billing/reports');
const { renderInvoiceHtml } = require('../services/billing/invoiceHtml');
const { today } = require('../utils/businessClock');

const REVENUE_LINES = ['crm_subscription', 'ads_management', 'web_services', 'other'];
const CYCLES = ['monthly', 'quarterly', 'yearly'];
const TIMINGS = ['advance', 'arrears'];
const STATUSES = ['draft', 'issued', 'partially_paid', 'paid', 'void'];
const OPEN = "('issued','partially_paid')";
const PAGE_SIZE = 50;
const D = (col) => `DATE_FORMAT(${col}, '%Y-%m-%d')`;
const CUSTOMER = "COALESCE(NULLIF(c.company,''), c.name)";

// ---- input checks (400 with field) ----
const bad = (message, field) => new BillingError(400, message, field);
const has = (v) => v !== undefined && v !== null && v !== '';
function id(v, field = 'id') {
    const n = Number(v);
    if (!/^\d+$/.test(String(v ?? '').trim()) || !Number.isSafeInteger(n) || n <= 0) throw bad('Invalid id', field);
    return n;
}
const optId = (v, field) => (has(v) ? id(v, field) : null);
function date(v, field) {
    const t = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) : NaN;
    // Date.parse gives NaN for month 13 and rolls 30 Feb over, so compare the round trip
    const ok = Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
    if (!ok) throw bad('Enter a valid date (YYYY-MM-DD)', field);
    return v;
}
const optDate = (v, field) => (has(v) ? date(v, field) : null);
function amount(v, field = 'amount') {
    const n = parseAmount(v);
    if (n == null) throw bad('Amount must be a number above 0', field);
    return n;
}
function oneOf(v, list, field) {
    if (!list.includes(v)) throw bad(`${field} must be one of: ${list.join(', ')}`, field);
    return v;
}
const page = (v) => (has(v) ? id(v, 'page') : 1);

// fy ('26-27') or from/to; neither means the current FY.
function range(q) {
    if (has(q.fy)) {
        const m = /^(\d{2})-(\d{2})$/.exec(q.fy);
        if (!m || (Number(m[1]) + 1) % 100 !== Number(m[2])) throw bad('FY must look like 26-27', 'fy');
        return { ...fyRange(q.fy), label: q.fy };
    }
    if (has(q.from) || has(q.to)) {
        const from = date(q.from, 'from'), to = date(q.to, 'to');
        if (to < from) throw bad('To is before from', 'to');
        return { from, to, label: `${from}_${to}` };
    }
    const fy = fyOf(today());
    return { ...fyRange(fy), label: fy };
}

const handle = (fn) => async (req, res) => {
    try {
        const out = await fn(req, res);
        if (out !== undefined) res.json(out);
    } catch (e) {
        if (e instanceof BillingError) return res.status(e.status).json({ error: e.message, field: e.field, ...e.extra });
        console.error('[billing]', req.method, req.originalUrl, e);
        res.status(500).json({ error: 'Billing request failed' });
    }
};
const created = (res, body) => res.status(201).json(body);

// ---- recurring charges ----
const CHARGE_SELECT = `SELECT id, client_id, tenant_id, description, revenue_line, amount, cycle, timing, anchor_day,
    ${D('next_invoice_date')} AS next_invoice_date, active, created_by, created_at, updated_at FROM recurring_charges`;
const chargeRow = (r) => r && { ...r, amount: round2(Number(r.amount)), active: !!r.active };

// Body merged over the existing charge (PATCH) or defaults (POST), fully validated.
function chargeInput(b, cur) {
    const pick = (k) => (b[k] !== undefined ? b[k] : cur?.[k]);
    const description = String(pick('description') ?? '').trim();
    if (!description || description.length > 500) throw bad('Description is required, up to 500 characters', 'description');
    const revenueLine = oneOf(pick('revenue_line') ?? 'other', REVENUE_LINES, 'revenue_line');
    const next = date(pick('next_invoice_date'), 'next_invoice_date');
    // a new date without an anchor moves the anchor to that date's day
    const anchorRaw = has(b.anchor_day) ? b.anchor_day
        : cur && b.next_invoice_date === undefined ? cur.anchor_day : Number(next.slice(8));
    const anchor = Number(anchorRaw);
    if (!Number.isInteger(anchor) || anchor < 1 || anchor > 31) throw bad('Anchor day must be 1-31', 'anchor_day');
    return {
        client_id: id(pick('client_id'), 'client_id'),
        tenant_id: optId(pick('tenant_id'), 'tenant_id'),
        description,
        revenue_line: revenueLine,
        amount: amount(pick('amount')),
        cycle: oneOf(pick('cycle') ?? 'monthly', CYCLES, 'cycle'),
        timing: oneOf(pick('timing') ?? (revenueLine === 'crm_subscription' ? 'advance' : 'arrears'), TIMINGS, 'timing'),
        anchor_day: anchor,
        next_invoice_date: next,
        active: pick('active') === undefined || [true, 1, '1', 'true'].includes(pick('active')) ? 1 : 0,
    };
}
const fkError = (e) => {
    if (e.code === 'ER_NO_REFERENCED_ROW_2' || e.code === 'ER_NO_REFERENCED_ROW') {
        throw bad(/tenant/.test(e.message) ? 'Tenant not found' : 'Choose a customer', /tenant/.test(e.message) ? 'tenant_id' : 'client_id');
    }
    throw e;
};
async function getCharge(chargeId) {
    const [[r]] = await pool.query(`${CHARGE_SELECT} WHERE id = ?`, [chargeId]);
    if (!r) throw new BillingError(404, 'Charge not found');
    return chargeRow(r);
}

// ---- handlers ----
module.exports = {
    getSettings: handle(() => settings.loadSettings(pool)),
    saveSettings: handle((req) => settings.saveSettings(pool, req.body || {})),

    listCharges: handle(async (req) => {
        const where = [], args = [];
        if (has(req.query.client_id)) { where.push('client_id = ?'); args.push(id(req.query.client_id, 'client_id')); }
        if (has(req.query.tenant_id)) { where.push('tenant_id = ?'); args.push(id(req.query.tenant_id, 'tenant_id')); }
        const [rows] = await pool.query(`${CHARGE_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC`, args);
        return rows.map(chargeRow);
    }),
    createCharge: handle(async (req, res) => {
        const c = chargeInput(req.body || {}, null);
        const [r] = await pool.query('INSERT INTO recurring_charges SET ?', [{ ...c, created_by: req.user?.id ?? null }]).catch(fkError);
        created(res, await getCharge(r.insertId));
    }),
    updateCharge: handle(async (req) => {
        const chargeId = id(req.params.id);
        const c = chargeInput(req.body || {}, await getCharge(chargeId));
        await pool.query('UPDATE recurring_charges SET ? WHERE id = ?', [c, chargeId]).catch(fkError);
        return getCharge(chargeId);
    }),

    listInvoices: handle(async (req) => {
        const q = req.query, where = [], args = [], day = today();
        if (has(q.status)) { where.push('i.status = ?'); args.push(oneOf(q.status, STATUSES, 'status')); }
        if (has(q.client_id)) { where.push('i.client_id = ?'); args.push(id(q.client_id, 'client_id')); }
        if (has(q.tenant_id)) { where.push('i.tenant_id = ?'); args.push(id(q.tenant_id, 'tenant_id')); }
        if (has(q.from)) { where.push('i.invoice_date >= ?'); args.push(date(q.from, 'from')); }
        if (has(q.to)) { where.push('i.invoice_date <= ?'); args.push(date(q.to, 'to')); }
        if (q.overdue === '1' || q.overdue === 'true') { where.push(`i.status IN ${OPEN} AND i.balance > 0 AND i.due_date < ?`); args.push(day); }
        const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const p = page(q.page);
        const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM invoices i ${w}`, args);
        const [rows] = await pool.query(
            `SELECT i.id, i.number, i.status, i.client_id, i.tenant_id, ${CUSTOMER} AS customer, ${D('i.invoice_date')} AS invoice_date,
                ${D('i.due_date')} AS due_date, i.total, i.amount_paid, i.amount_credited, i.balance, i.sent_at, i.send_error
             FROM invoices i JOIN clients c ON c.id = i.client_id ${w}
             ORDER BY i.invoice_date DESC, i.id DESC LIMIT ? OFFSET ?`, [...args, PAGE_SIZE, (p - 1) * PAGE_SIZE]);
        const data = rows.map((r) => {
            for (const k of ['total', 'amount_paid', 'amount_credited', 'balance']) r[k] = round2(Number(r[k]));
            r.overdue = ['issued', 'partially_paid'].includes(r.status) && r.balance > 0 && r.due_date < day;
            return r;
        });
        return { data, total: Number(n) };
    }),
    createInvoice: handle(async (req, res) => {
        const b = req.body || {};
        const invoiceId = await invoices.createDraft(pool, {
            clientId: id(b.client_id, 'client_id'), invoiceDate: date(b.invoice_date, 'invoice_date'), dueDate: date(b.due_date, 'due_date'),
            periodStart: optDate(b.period_start, 'period_start'), periodEnd: optDate(b.period_end, 'period_end'),
            notes: b.notes ?? null, lines: b.lines,
        }, req.user?.id);
        created(res, await invoices.getInvoice(pool, invoiceId));
    }),
    updateInvoice: handle(async (req) => {
        const invoiceId = id(req.params.id), b = req.body || {};
        await invoices.updateDraft(pool, invoiceId, {
            clientId: id(b.client_id, 'client_id'), invoiceDate: date(b.invoice_date, 'invoice_date'), dueDate: date(b.due_date, 'due_date'),
            periodStart: optDate(b.period_start, 'period_start'), periodEnd: optDate(b.period_end, 'period_end'),
            notes: b.notes ?? null, lines: b.lines,
        });
        return invoices.getInvoice(pool, invoiceId);
    }),
    deleteInvoice: handle(async (req) => {
        const invoiceId = id(req.params.id);
        await invoices.deleteDraft(pool, invoiceId);
        return { deleted: true, id: invoiceId };
    }),
    getInvoice: handle((req) => invoices.getInvoice(pool, id(req.params.id))),
    invoicePdf: handle(async (req, res) => {
        const inv = await invoices.getInvoice(pool, id(req.params.id));
        const pdf = await delivery.defaultDeps().pdf.generateFromHtml(renderInvoiceHtml(inv, { paymentLinkUrl: inv.payment_link_url }));
        const name = inv.number ? inv.number.replace(/\//g, '-') : `draft-${inv.id}`;
        res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${name}.pdf"` });
        res.send(pdf);
    }),
    issueInvoice: handle((req) => invoices.issue(pool, id(req.params.id), req.user?.id)),
    issueBulk: handle(async (req) => {
        const ids = req.body?.ids;
        if (!Array.isArray(ids) || !ids.length) throw bad('Choose at least one invoice', 'ids');
        const list = ids.map((v) => id(v, 'ids'));
        const results = [];
        for (const invoiceId of list) {
            try {
                const inv = await invoices.issue(pool, invoiceId, req.user?.id);
                results.push({ id: invoiceId, ok: true, number: inv.number });
            } catch (e) {
                if (!(e instanceof BillingError)) throw e;
                results.push({ id: invoiceId, ok: false, status: e.status, error: e.message, field: e.field, ...e.extra });
            }
        }
        return { results };
    }),
    sendInvoice: handle((req) => delivery.sendInvoice(delivery.defaultDeps(), id(req.params.id))),
    paymentLink: handle(async (req) => ({ payment_link_url: await delivery.ensurePaymentLink(delivery.defaultDeps(), id(req.params.id)) })),
    voidInvoice: handle((req) => invoices.voidInvoice(pool, id(req.params.id), req.body?.reason, req.user?.id)),
    createCreditNote: handle(async (req, res) => {
        const b = req.body || {};
        const noteId = await invoices.createCreditNote(pool, id(req.params.id),
            { date: date(b.date, 'date'), amount: amount(b.amount), reason: b.reason ?? null }, req.user?.id);
        const [[cn]] = await pool.query(`SELECT *, ${D('note_date')} AS note_date FROM credit_notes WHERE id = ?`, [noteId]);
        for (const k of ['taxable', 'cgst', 'sgst', 'igst', 'total']) cn[k] = round2(Number(cn[k]));
        created(res, cn);
    }),

    listReceipts: handle(async (req) => {
        const q = req.query, where = [], args = [];
        if (has(q.client_id)) { where.push('r.client_id = ?'); args.push(id(q.client_id, 'client_id')); }
        if (has(q.from)) { where.push('r.received_on >= ?'); args.push(date(q.from, 'from')); }
        if (has(q.to)) { where.push('r.received_on <= ?'); args.push(date(q.to, 'to')); }
        const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const p = page(q.page);
        const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM receipts r ${w}`, args);
        const [rows] = await pool.query(
            `SELECT r.id, r.client_id, ${CUSTOMER} AS customer, ${D('r.received_on')} AS received_on, r.amount, r.method, r.reference,
                r.is_legacy, r.revenue_line, r.notes, r.voided_at,
                (SELECT COALESCE(SUM(a.amount),0) FROM receipt_allocations a WHERE a.receipt_id = r.id) AS allocated
             FROM receipts r JOIN clients c ON c.id = r.client_id ${w}
             ORDER BY r.received_on DESC, r.id DESC LIMIT ? OFFSET ?`, [...args, PAGE_SIZE, (p - 1) * PAGE_SIZE]);
        const data = rows.map((r) => {
            const amt = round2(Number(r.amount)), allocated = round2(Number(r.allocated));
            // credit left to apply; voided and legacy receipts carry none (same rule as receipts.allocateCredit)
            const unallocated = r.voided_at || r.is_legacy ? 0 : round2(amt - allocated);
            return { ...r, amount: amt, allocated, unallocated };
        });
        return { data, total: Number(n) };
    }),
    createReceipt: handle(async (req, res) => {
        const b = req.body || {};
        const allocations = b.allocations == null ? [] : b.allocations;
        if (!Array.isArray(allocations)) throw bad('Allocations must be a list', 'allocations');
        const receipt = await receipts.record(pool, {
            clientId: id(b.client_id, 'client_id'), receivedOn: date(b.received_on, 'received_on'), amount: amount(b.amount),
            method: b.method, reference: b.reference, notes: b.notes ?? null, idempotencyKey: b.idempotency_key || null,
            revenueLine: has(b.revenue_line) ? oneOf(b.revenue_line, REVENUE_LINES, 'revenue_line') : null,
            allocations: allocations.map((a, i) => ({
                invoiceId: id(a?.invoice_id ?? a?.invoiceId, `allocations.${i}.invoice_id`),
                amount: amount(a?.amount, `allocations.${i}.amount`),
            })),
        }, req.user?.id);
        created(res, receipt);
    }),
    voidReceipt: handle((req) => receipts.voidReceipt(pool, id(req.params.id), req.user?.id)),
    allocateReceipt: handle((req) => receipts.allocateCredit(pool, {
        receiptId: id(req.params.id), invoiceId: id(req.body?.invoice_id, 'invoice_id'), amount: amount(req.body?.amount),
    })),

    remindClient: handle((req) => delivery.sendReminder(delivery.defaultDeps(), id(req.params.id))),

    // Customer-income deposits with no receipt yet, whether or not a customer was picked in the Finance Tracker.
    listLegacyDeposits: handle(async () => {
        const [rows] = await pool.query(
            `SELECT id, ${D('date')} AS date, vendor, amount, category, description, payment_method, client_id FROM expenses
             WHERE type = 'deposit' AND category IN (?) AND source_id IS NULL AND deleted_at IS NULL
             ORDER BY date DESC, id DESC`, [reports.DEPOSIT_NEEDS_CLIENT]);
        const [clients] = await pool.query('SELECT id, name, company, billing_name FROM clients');
        const byId = new Map(clients.map((c) => [c.id, c]));
        return rows.map((r) => {
            let suggestions = customers.suggestForText(`${r.vendor || ''} ${r.description || ''}`, clients);
            const own = byId.get(r.client_id);
            // the customer already picked on the deposit goes first
            if (own) {
                suggestions = [{ client_id: own.id, name: own.name || own.company || own.billing_name, score: 1 },
                    ...suggestions.filter((s) => s.client_id !== own.id)].slice(0, 3);
            }
            return { ...r, amount: round2(Number(r.amount)), suggestions };
        });
    }),
    linkLegacyDeposit: handle(async (req) => {
        const expenseId = id(req.params.expenseId, 'expenseId');
        const clientId = id(req.body?.client_id, 'client_id');
        const revenueLine = has(req.body?.revenue_line) ? oneOf(req.body.revenue_line, REVENUE_LINES, 'revenue_line') : null;
        const [[e]] = await pool.query(
            `SELECT id, ${D('date')} AS date, amount, payment_method, description FROM expenses
             WHERE id = ? AND type = 'deposit' AND deleted_at IS NULL`, [expenseId]);
        if (!e) throw new BillingError(404, 'Deposit not found');
        return receipts.record(pool, {
            clientId, receivedOn: e.date, amount: e.amount, revenueLine, isLegacy: true, legacyExpenseId: e.id,
            // expenses.payment_method values are a subset of receipt methods
            method: receipts.METHOD_ACCOUNT[e.payment_method] ? e.payment_method : 'other',
            notes: e.description || null,
        }, req.user?.id);
    }),

    dues: handle((req) => reports.dues(pool, { today: today(), clientId: optId(req.query.client_id, 'client_id') })),
    collections: handle((req) => {
        const { from, to } = range(req.query);
        const revenueLine = has(req.query.revenue_line) ? oneOf(req.query.revenue_line, [...REVENUE_LINES, 'unassigned'], 'revenue_line') : null;
        return reports.collections(pool, { from, to, clientId: optId(req.query.client_id, 'client_id'), revenueLine });
    }),
    profit: handle((req) => {
        const { from, to } = range(req.query);
        return reports.profit(pool, { from, to, basis: oneOf(req.query.basis || 'invoiced', ['invoiced', 'received'], 'basis') });
    }),
    gstThreshold: handle(() => reports.gstThreshold(pool, { today: today() })),

    exportCsv: (kind, fn) => handle(async (req, res) => {
        const { from, to, label } = range(req.query);
        const body = await reports[fn](pool, { from, to });
        res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${kind}-${label}.csv"` });
        res.send(body);
    }),

    tenantSummary: handle(async (req) => {
        const tenantId = id(req.params.tenantId, 'tenantId');
        const [[client]] = await pool.query(
            'SELECT id, name, company, billing_name, email, phone, gstin, state_code FROM clients WHERE tenant_id = ?', [tenantId]);
        if (!client) throw new BillingError(404, 'No billing customer for this tenant');
        const [[charge]] = await pool.query(
            `${CHARGE_SELECT} WHERE tenant_id = ? OR client_id = ? ORDER BY active DESC, tenant_id IS NULL, id DESC LIMIT 1`,
            [tenantId, client.id]);
        const [[open]] = await pool.query(
            `SELECT COALESCE(SUM(balance),0) AS balance, COALESCE(MAX(balance > 0 AND due_date < ?),0) AS overdue
             FROM invoices WHERE client_id = ? AND status IN ${OPEN}`, [today(), client.id]);
        const [[last]] = await pool.query(
            `SELECT amount, ${D('received_on')} AS received_on FROM receipts WHERE client_id = ? AND voided_at IS NULL
             ORDER BY received_on DESC, id DESC LIMIT 1`, [client.id]);
        return {
            client,
            charge: chargeRow(charge) || null,
            next_invoice_date: charge?.active ? charge.next_invoice_date : null,
            balance: round2(Number(open.balance)),
            overdue: Number(open.overdue) === 1,
            last_receipt: last ? { amount: round2(Number(last.amount)), received_on: last.received_on } : null,
        };
    }),
};
