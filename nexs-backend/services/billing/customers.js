const { round2 } = require('./money');

// One client per tenant. Safe to call twice: the first client row for tenant_id wins.
async function ensureForTenant(db, tenant) {
    const [[have]] = await db.query('SELECT id FROM clients WHERE tenant_id = ?', [tenant.id]);
    if (have) return have.id;
    const [r] = await db.query(
        'INSERT IGNORE INTO clients (name, company, email, phone, tenant_id) VALUES (?,?,?,?,?)',
        [tenant.business_name || tenant.name, tenant.business_name || tenant.name,
            tenant.email || null, tenant.phone || null, tenant.id]);
    if (r.insertId) return r.insertId;
    const [[row]] = await db.query('SELECT id FROM clients WHERE tenant_id = ?', [tenant.id]);
    return row.id;
}

const letters = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
const tokens = (s) => String(s || '').toLowerCase().split(/[^a-z]+/).filter(Boolean);
const trigrams = (s) => { const o = new Set(); for (let i = 0; i + 3 <= s.length; i++) o.add(s.slice(i, i + 3)); return o; };
const jaccard = (a, b) => {
    if (!a.size || !b.size) return 0;
    let n = 0; for (const x of a) if (b.has(x)) n++;
    return n / (a.size + b.size - n);
};

function similarity(text, candidate) {
    const a = letters(text), b = letters(candidate);
    if (!a || !b) return 0;
    return Math.max(jaccard(trigrams(a), trigrams(b)), jaccard(new Set(tokens(text)), new Set(tokens(candidate))));
}

function suggestForText(text, clients) {
    return clients
        .map(c => ({
            client_id: c.id,
            name: c.name || c.company || c.billing_name,
            score: Math.max(...[c.name, c.company, c.billing_name].map(n => similarity(text, n))),
        }))
        .filter(s => s.score > 0)
        .sort((x, y) => y.score - x.score)
        .slice(0, 3);
}

async function creditOf(db, clientId) {
    const [[r]] = await db.query(
        `SELECT COALESCE(SUM(r.amount),0) AS paid,
                COALESCE((SELECT SUM(a.amount) FROM receipt_allocations a JOIN receipts r2 ON r2.id=a.receipt_id
                          WHERE r2.client_id=? AND r2.voided_at IS NULL AND r2.is_legacy=0),0) AS used
         FROM receipts r WHERE r.client_id=? AND r.voided_at IS NULL AND r.is_legacy=0`,
        [clientId, clientId]);
    return round2(Number(r.paid) - Number(r.used));
}

async function statement(db, clientId) {
    const [[client]] = await db.query('SELECT * FROM clients WHERE id = ?', [clientId]);
    if (!client) return null;
    const [invoices] = await db.query(
        "SELECT id, number, status, invoice_date, due_date, total, amount_paid, amount_credited, balance FROM invoices WHERE client_id=? AND status<>'draft' ORDER BY invoice_date, id", [clientId]);
    const [credit_notes] = await db.query(
        'SELECT id, number, invoice_id, note_date, total, reason FROM credit_notes WHERE client_id=? ORDER BY note_date, id', [clientId]);
    const [receipts] = await db.query(
        'SELECT id, received_on, amount, method, reference, is_legacy, voided_at FROM receipts WHERE client_id=? ORDER BY received_on, id', [clientId]);
    return { client, invoices, credit_notes, receipts, credit: await creditOf(db, clientId) };
}

module.exports = { ensureForTenant, suggestForText, creditOf, statement };
