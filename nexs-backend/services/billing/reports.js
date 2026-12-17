// Billing reports and CA exports. Dates are 'YYYY-MM-DD' strings, formatted in SQL so no Date object is parsed.
const { round2, fyOf, fyRange, ageBucket } = require('./money');

const D = (col) => `DATE_FORMAT(${col}, '%Y-%m-%d')`;
const M = (col) => `DATE_FORMAT(${col}, '%Y-%m')`;
const num = (x) => round2(Number(x || 0));
const LIVE = ['issued', 'partially_paid', 'paid'];
const CUSTOMER = "COALESCE(NULLIF(c.company,''), c.name)";
const DEPOSIT_NEEDS_CLIENT = ['Client Payment', 'Subscription Revenue', 'Sales'];
const GST_LIMIT = 2000000, GST_WARN = 1500000;

const sumBy = (rows, key, val) => {
    const m = new Map();
    for (const r of rows) m.set(r[key], round2((m.get(r[key]) || 0) + r[val]));
    return m;
};
const byAmountDesc = (a, b) => b.amount - a.amount || String(a.line ?? a.name).localeCompare(String(b.line ?? b.name));

async function dues(db, { today, clientId } = {}) {
    const [rows] = await db.query(
        `SELECT i.client_id, ${CUSTOMER} AS name, ${D('i.due_date')} AS due, i.balance
         FROM invoices i JOIN clients c ON c.id=i.client_id
         WHERE i.status IN ('issued','partially_paid') AND i.balance > 0 ${clientId ? 'AND i.client_id=?' : ''}
         ORDER BY name, i.id`, clientId ? [clientId] : []);
    const KEY = { current: 'current', '0-30': 'b0_30', '31-60': 'b31_60', '61-90': 'b61_90', '90+': 'b90' };
    const out = new Map();
    for (const r of rows) {
        const o = out.get(r.client_id) || { client_id: r.client_id, name: r.name, current: 0, b0_30: 0, b31_60: 0, b61_90: 0, b90: 0, total: 0 };
        const k = KEY[ageBucket(r.due, today)], b = num(r.balance);
        o[k] = round2(o[k] + b);
        o.total = round2(o.total + b);
        out.set(r.client_id, o);
    }
    return [...out.values()];
}

// Cash pieces per receipt: allocated money is split over the invoice's lines by line amount / divisor,
// the rest (unallocated, legacy) goes to the receipt's own line, else 'unassigned'. Each piece is round2'd,
// so a split can drift by a cent from the receipt.
// divisor 'total' gives pre-tax income (GST share dropped), 'subtotal' splits the gross cash.
async function receiptPieces(db, from, to, divisor) {
    const [rcs] = await db.query(
        `SELECT r.id, r.client_id, ${CUSTOMER} AS name, ${M('r.received_on')} AS month, r.amount, r.revenue_line
         FROM receipts r JOIN clients c ON c.id=r.client_id
         WHERE r.voided_at IS NULL AND r.received_on BETWEEN ? AND ?`, [from, to]);
    if (!rcs.length) return [];
    const [al] = await db.query(
        `SELECT a.receipt_id, a.amount, i.total, i.subtotal, ii.revenue_line, SUM(ii.amount) AS line_amount
         FROM receipt_allocations a JOIN invoices i ON i.id=a.invoice_id JOIN invoice_items ii ON ii.invoice_id=i.id
         WHERE a.receipt_id IN (?) GROUP BY a.id, ii.revenue_line`, [rcs.map((r) => r.id)]);
    const [sums] = await db.query(
        'SELECT receipt_id, SUM(amount) AS s FROM receipt_allocations WHERE receipt_id IN (?) GROUP BY receipt_id', [rcs.map((r) => r.id)]);
    const allocated = new Map(sums.map((s) => [s.receipt_id, num(s.s)]));
    const byReceipt = new Map(rcs.map((r) => [r.id, r]));
    const pieces = [];
    for (const a of al) {
        const r = byReceipt.get(a.receipt_id), den = Number(a[divisor]);
        if (den > 0) pieces.push({ client_id: r.client_id, name: r.name, month: r.month, line: a.revenue_line, amount: round2(Number(a.amount) * Number(a.line_amount) / den) });
    }
    for (const r of rcs) {
        const rest = round2(num(r.amount) - (allocated.get(r.id) || 0));
        if (rest > 0) pieces.push({ client_id: r.client_id, name: r.name, month: r.month, line: r.revenue_line || 'unassigned', amount: rest });
    }
    return pieces;
}

async function collections(db, { from, to, clientId, revenueLine } = {}) {
    let p = await receiptPieces(db, from, to, 'subtotal');
    if (clientId) p = p.filter((x) => x.client_id === Number(clientId));
    if (revenueLine) p = p.filter((x) => x.line === revenueLine);
    const byMonth = [...sumBy(p, 'month', 'amount')].map(([month, amount]) => ({ month, amount })).sort((a, b) => a.month.localeCompare(b.month));
    const names = new Map(p.map((x) => [x.client_id, x.name]));
    const byClient = [...sumBy(p, 'client_id', 'amount')].map(([id, amount]) => ({ client_id: id, name: names.get(id), amount })).sort(byAmountDesc);
    const byLine = [...sumBy(p, 'line', 'amount')].map(([line, amount]) => ({ line, amount })).sort(byAmountDesc);
    return { byMonth, byClient, byLine };
}

// Pre-tax invoiced income: live invoices' subtotal by invoice_date, less credit notes' taxable by note_date.
async function invoicedIncome(db, from, to) {
    const [inv] = await db.query(
        `SELECT ${M('invoice_date')} AS month, SUM(subtotal) AS amount FROM invoices
         WHERE status IN (?) AND invoice_date BETWEEN ? AND ? GROUP BY month`, [LIVE, from, to]);
    const [cn] = await db.query(
        `SELECT ${M('note_date')} AS month, SUM(taxable) AS amount FROM credit_notes
         WHERE note_date BETWEEN ? AND ? GROUP BY month`, [from, to]);
    const [lines] = await db.query(
        `SELECT ii.revenue_line AS line, SUM(ii.amount) AS amount FROM invoice_items ii JOIN invoices i ON i.id=ii.invoice_id
         WHERE i.status IN (?) AND i.invoice_date BETWEEN ? AND ? GROUP BY ii.revenue_line`, [LIVE, from, to]);
    const month = new Map();
    for (const r of inv) month.set(r.month, num(r.amount));
    let credited = 0;
    for (const r of cn) { month.set(r.month, round2((month.get(r.month) || 0) - num(r.amount))); credited = round2(credited + num(r.amount)); }
    const byLine = lines.map((l) => ({ line: l.line, amount: num(l.amount) }));
    if (credited) byLine.push({ line: 'credit_notes', amount: -credited });
    return { month, byLine: byLine.sort(byAmountDesc), total: round2([...month.values()].reduce((s, v) => s + v, 0)) };
}

async function profit(db, { from, to, basis = 'invoiced' } = {}) {
    let income, byLine;
    if (basis === 'received') {
        const p = await receiptPieces(db, from, to, 'total');
        income = sumBy(p, 'month', 'amount');
        byLine = [...sumBy(p, 'line', 'amount')].map(([line, amount]) => ({ line, amount })).sort(byAmountDesc);
    } else {
        ({ month: income, byLine } = await invoicedIncome(db, from, to));
    }
    const [exp] = await db.query(
        `SELECT ${M('date')} AS month, SUM(amount) AS amount FROM expenses
         WHERE type='expense' AND status='approved' AND deleted_at IS NULL AND date BETWEEN ? AND ? GROUP BY month`, [from, to]);
    const expense = new Map(exp.map((e) => [e.month, num(e.amount)]));
    const [[cap]] = await db.query(
        `SELECT COALESCE(SUM(CASE WHEN category='Capital In' THEN amount END),0) AS cin,
            COALESCE(SUM(CASE WHEN category='Capital Out' THEN amount END),0) AS cout
         FROM expenses WHERE type='capital' AND status='approved' AND deleted_at IS NULL AND date BETWEEN ? AND ?`, [from, to]);
    const months = [...new Set([...income.keys(), ...expense.keys()])].sort();
    const byMonth = months.map((month) => {
        const i = income.get(month) || 0, e = expense.get(month) || 0;
        return { month, income: i, expense: e, profit: round2(i - e) };
    });
    return { byMonth, byLine, capital: { in: num(cap.cin), out: num(cap.cout) } };
}

// Turnover: pre-tax invoiced income plus linked old deposits (legacy receipts have no invoice).
async function gstThreshold(db, { today }) {
    const fy = fyOf(today), { from, to } = fyRange(fy);
    const { total: invoiced } = await invoicedIncome(db, from, to);
    const [[l]] = await db.query(
        `SELECT COALESCE(SUM(amount),0) AS s FROM receipts
         WHERE is_legacy=1 AND voided_at IS NULL AND received_on BETWEEN ? AND ?`, [from, to]);
    const turnover = round2(invoiced + num(l.s));
    return { fy, turnover, limit: GST_LIMIT, warnAt: GST_WARN, warn: turnover >= GST_WARN };
}

async function unlinkedDeposits(db) {
    const [[r]] = await db.query(
        `SELECT COUNT(*) AS n FROM expenses WHERE type='deposit' AND category IN (?)
         AND client_id IS NULL AND source_id IS NULL AND deleted_at IS NULL`, [DEPOSIT_NEEDS_CLIENT]);
    return Number(r.n);
}

// CSV. Formula-leading cells get a quote prefix; numeric columns are passed as {n} and stay numeric.
const cell = (v) => {
    if (v && typeof v === 'object') return round2(v.n).toFixed(2);
    let s = v == null ? '' : String(v);
    if (/^[=+\-@]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (header, rows) => `﻿${[header, ...rows.map((r) => r.map(cell).join(','))].join('\r\n')}\r\n`;
const n = (x) => ({ n: Number(x || 0) });
const parse = (j) => { try { return typeof j === 'string' ? JSON.parse(j) : j || {}; } catch (_) { return {}; } };

async function salesRegisterCsv(db, { from, to }) {
    const [inv] = await db.query(
        `SELECT number, ${D('invoice_date')} AS date, bill_to, subtotal, cgst, sgst, igst, total, status FROM invoices
         WHERE status IN (?) AND invoice_date BETWEEN ? AND ?`, [LIVE, from, to]);
    const [cn] = await db.query(
        `SELECT cn.number, ${D('cn.note_date')} AS date, i.bill_to, cn.taxable, cn.cgst, cn.sgst, cn.igst, cn.total
         FROM credit_notes cn JOIN invoices i ON i.id=cn.invoice_id WHERE cn.note_date BETWEEN ? AND ?`, [from, to]);
    const rows = [
        ...inv.map((r) => ({ ...r, taxable: r.subtotal, sign: 1 })),
        ...cn.map((r) => ({ ...r, status: 'credit_note', sign: -1 })),
    ].sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
    return csv('Number,Date,Customer,GSTIN,Taxable,CGST,SGST,IGST,Total,Status', rows.map((r) => {
        const b = parse(r.bill_to), s = r.sign;
        return [r.number, r.date, b.name, b.gstin, n(s * r.taxable), n(s * r.cgst), n(s * r.sgst), n(s * r.igst), n(s * r.total), r.status];
    }));
}

async function receiptsRegisterCsv(db, { from, to }) {
    const [rows] = await db.query(
        `SELECT ${D('r.received_on')} AS date, ${CUSTOMER} AS name, r.amount, r.method, r.reference, r.is_legacy,
            (SELECT GROUP_CONCAT(i.number ORDER BY i.id SEPARATOR ' ') FROM receipt_allocations a JOIN invoices i ON i.id=a.invoice_id
             WHERE a.receipt_id=r.id) AS invoices
         FROM receipts r JOIN clients c ON c.id=r.client_id
         WHERE r.voided_at IS NULL AND r.received_on BETWEEN ? AND ? ORDER BY r.received_on, r.id`, [from, to]);
    return csv('Date,Customer,Amount,Method,Reference,Invoices,Legacy',
        rows.map((r) => [r.date, r.name, n(r.amount), r.method, r.reference, r.invoices, r.is_legacy ? 'yes' : 'no']));
}

async function expenseRegisterCsv(db, { from, to }) {
    const [rows] = await db.query(
        `SELECT ${D('date')} AS date, vendor, category, description, amount, tax_amount, account, payment_method FROM expenses
         WHERE type='expense' AND status='approved' AND deleted_at IS NULL AND date BETWEEN ? AND ? ORDER BY date, id`, [from, to]);
    return csv('Date,Vendor,Category,Description,Amount,GST,Account,Method',
        rows.map((r) => [r.date, r.vendor, r.category, r.description, n(r.amount), n(r.tax_amount), r.account, r.payment_method]));
}

module.exports = { dues, collections, profit, gstThreshold, unlinkedDeposits, salesRegisterCsv, receiptsRegisterCsv, expenseRegisterCsv, DEPOSIT_NEEDS_CLIENT };
