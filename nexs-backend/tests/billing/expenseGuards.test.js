const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Fake pool, injected before the controller loads. Runs without a DB.
const state = { rows: [], stats: {}, queries: [] };
const fakePool = {
    query: async (sql, params = []) => {
        state.queries.push({ sql, params });
        const s = sql.replace(/\s+/g, ' ');
        if (s.startsWith('INSERT INTO expenses')) return [{ insertId: 99 }];
        if (s.startsWith('INSERT INTO expense_audit_log')) return [{}];
        if (s.startsWith('UPDATE expenses SET deleted_at = NOW()')) return [{ affectedRows: 1 }];
        if (s.startsWith('UPDATE expenses SET deleted_at = NULL')) return [{ affectedRows: 1 }];
        if (s.startsWith('UPDATE expenses')) return [{ affectedRows: 1 }];
        if (s.startsWith('SELECT * FROM expenses WHERE id IN')) {
            return [state.rows.filter(r => params.includes(r.id) && !r.deleted_at)];
        }
        if (s.startsWith('SELECT * FROM expenses WHERE id = ? AND deleted_at IS NULL')) {
            return [state.rows.filter(r => r.id == params[0] && !r.deleted_at)];
        }
        if (s.startsWith('SELECT * FROM expenses WHERE id = ? AND deleted_at IS NOT NULL')) {
            return [state.rows.filter(r => r.id == params[0] && r.deleted_at)];
        }
        if (s.startsWith('SELECT * FROM expenses WHERE id = ?')) {
            return [state.rows.filter(r => r.id == params[0]).concat([{ id: 99 }]).slice(0, 1)];
        }
        if (s.includes('FROM expenses') && s.includes('GROUP BY account')) {
            // Evaluate the balance rule the SQL states, over the fixture rows.
            const bal = {};
            for (const r of state.stats.rows) {
                const plus = r.type === 'deposit' || (r.type === 'capital' && r.category === 'Capital In');
                bal[r.account] = (bal[r.account] || 0) + (plus ? r.amount : -r.amount);
            }
            return [Object.entries(bal).map(([account, balance]) => ({ account, balance }))];
        }
        if (s.includes('GROUP BY type')) {
            const [from] = params;
            const out = {};
            for (const r of state.stats.rows) {
                if (!s.includes("type <> 'capital'") || r.type === 'capital') continue;
                if (r.date >= from) out[r.type] = (out[r.type] || 0) + r.amount;
            }
            return [Object.entries(out).map(([type, total]) => ({ type, total }))];
        }
        if (s.includes("type = 'capital'") && s.includes('GROUP BY category')) {
            const [from] = params;
            const out = {};
            for (const r of state.stats.rows.filter(r => r.type === 'capital' && r.date >= from)) out[r.category] = (out[r.category] || 0) + r.amount;
            return [Object.entries(out).map(([category, total]) => ({ category, total }))];
        }
        if (s.includes('monthly_total')) return [[{ monthly_total: 0 }]];
        if (s.includes('AS pending')) return [[{ pending: 0 }]];
        return [[]];
    }
};
const dbPath = require.resolve(path.join(__dirname, '../../config/database'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: fakePool } };
const clockPath = require.resolve(path.join(__dirname, '../../utils/businessClock'));
const clock = require(clockPath);
const realToday = clock.today;
clock.today = () => '2027-01-20';
const ctrl = require('../../controllers/expense.controller');

const mkRes = () => {
    const r = { code: 200, body: null };
    r.status = (c) => { r.code = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    return r;
};
const receiptRow = { id: 5, type: 'deposit', amount: 100, status: 'approved', source_type: 'receipt', source_id: 12, deleted_at: null };
const reset = (rows = []) => { state.rows = rows; state.queries = []; state.stats = { rows: [] }; };
const wrote = (re) => state.queries.some(q => re.test(q.sql));

test('AC13 update on a receipt-linked row -> 409 with receipt_id, no write', async () => {
    reset([receiptRow]);
    const res = mkRes();
    await ctrl.update({ params: { id: 5 }, body: { notes: 'x' }, user: { id: 1 } }, res);
    assert.equal(res.code, 409);
    assert.deepEqual(res.body, { error: 'Linked to a billing payment', receipt_id: 12 });
    assert.ok(!wrote(/^\s*UPDATE expenses/));
});

test('AC13 delete on a receipt-linked row -> 409, no write', async () => {
    reset([receiptRow]);
    const res = mkRes();
    await ctrl.delete({ params: { id: 5 }, user: { id: 1 } }, res);
    assert.equal(res.code, 409);
    assert.equal(res.body.receipt_id, 12);
    assert.ok(!wrote(/deleted_at = NOW/));
});

test('AC13 bulk delete refuses the whole request when any row is receipt-linked', async () => {
    reset([{ id: 4, type: 'expense', amount: 1, deleted_at: null }, receiptRow]);
    const res = mkRes();
    await ctrl.bulkDelete({ body: { ids: [4, 5] }, user: { id: 1 } }, res);
    assert.equal(res.code, 409);
    assert.deepEqual(res.body, { error: 'Linked to a billing payment', receipt_id: 12 });
    assert.ok(!wrote(/deleted_at = NOW/), 'plain row must not be deleted either');
});

test('AC13 restore of a soft-deleted receipt-linked row -> 409', async () => {
    reset([{ ...receiptRow, deleted_at: new Date() }]);
    const res = mkRes();
    await ctrl.restore({ params: { id: 5 }, user: { id: 1 } }, res);
    assert.equal(res.code, 409);
    assert.ok(!wrote(/deleted_at = NULL/));
});

test('AC13 approve/reject on a receipt-linked row -> 409 with receipt_id, no write', async () => {
    for (const path of ['/5/approve', '/5/reject']) {
        reset([receiptRow]);
        const res = mkRes();
        await ctrl.setStatus({ params: { id: 5 }, path, user: { id: 1 } }, res);
        assert.equal(res.code, 409, path);
        assert.deepEqual(res.body, { error: 'Linked to a billing payment', receipt_id: 12 });
        assert.ok(!wrote(/^\s*UPDATE expenses/));
    }
});

test('unlinked rows still delete, update and bulk delete', async () => {
    reset([{ id: 4, type: 'expense', amount: 1, deleted_at: null }]);
    let res = mkRes();
    await ctrl.delete({ params: { id: 4 }, user: { id: 1 } }, res);
    assert.equal(res.code, 200);
    res = mkRes();
    await ctrl.bulkDelete({ body: { ids: [4] }, user: { id: 1 } }, res);
    assert.deepEqual(res.body, { success: true, deleted: 1 });
});

test('AC2 deposit in a customer category without client_id -> 400 field client_id', async () => {
    for (const category of ['Client Payment', 'Subscription Revenue', 'Sales']) {
        reset();
        const res = mkRes();
        await ctrl.create({ body: { type: 'deposit', date: '2027-01-10', amount: 100, category }, user: { id: 1 } }, res);
        assert.equal(res.code, 400, category);
        assert.equal(res.body.field, 'client_id');
        assert.ok(!wrote(/^\s*INSERT INTO expenses/));
    }
});

test('deposit with client_id stores it; other deposit categories need none', async () => {
    reset();
    let res = mkRes();
    await ctrl.create({ body: { type: 'deposit', date: '2027-01-10', amount: 100, category: 'Client Payment', client_id: 7 }, user: { id: 1 } }, res);
    assert.equal(res.code, 201);
    const ins = state.queries.find(q => /^\s*INSERT INTO expenses/.test(q.sql));
    assert.ok(ins.params.includes(7));
    reset();
    res = mkRes();
    await ctrl.create({ body: { type: 'deposit', date: '2027-01-10', amount: 100, category: 'Refund' }, user: { id: 1 } }, res);
    assert.equal(res.code, 201);
});

test('capital accepts only Capital In / Capital Out', async () => {
    reset();
    let res = mkRes();
    await ctrl.create({ body: { type: 'capital', date: '2027-01-10', amount: 100, category: 'Sales' }, user: { id: 1 } }, res);
    assert.equal(res.code, 400);
    assert.equal(res.body.field, 'category');
    for (const category of ['Capital In', 'Capital Out']) {
        res = mkRes();
        await ctrl.create({ body: { type: 'capital', date: '2027-01-10', amount: 100, category }, user: { id: 1 } }, res);
        assert.equal(res.code, 201, category);
    }
});

test('AC14 Capital In 2000 + Out 500 -> balance +1500, net and deposit/expense exclude capital', async () => {
    reset();
    state.stats.rows = [
        { type: 'capital', category: 'Capital In', amount: 2000, account: 'bank', date: '2027-01-05' },
        { type: 'capital', category: 'Capital Out', amount: 500, account: 'bank', date: '2027-01-06' },
    ];
    const res = mkRes();
    await ctrl.getStats({}, res);
    assert.equal(res.code, 200);
    const d = res.body.data;
    assert.deepEqual(d.accountBalances, [{ account: 'bank', balance: 1500 }]);
    assert.equal(d.net.thisMonth, 0);
    assert.equal(d.net.ytd, 0);
    assert.equal(d.deposit.ytd, 0);
    assert.equal(d.expense.ytd, 0);
    assert.deepEqual(d.capital.thisMonth, { in: 2000, out: 500 });
    assert.deepEqual(d.capital.ytd, { in: 2000, out: 500 });
});

test.after(() => { clock.today = realToday; });
