const { fyOf, formatNumber } = require('./money');

// Must run inside withTx: the row lock taken by the upsert is held until commit.
// One atomic upsert: INSERT IGNORE + SELECT FOR UPDATE deadlocks under concurrency (S->X lock upgrade).
async function nextNumber(conn, kind, date, prefix) {
    const fy = fyOf(date);
    await conn.query(
        'INSERT INTO billing_series (kind, fy, next_no) VALUES (?,?,2) ON DUPLICATE KEY UPDATE next_no = next_no + 1',
        [kind, fy]);
    // next_no is already incremented, so this transaction's number is next_no - 1
    const [[row]] = await conn.query('SELECT next_no - 1 AS n FROM billing_series WHERE kind=? AND fy=?', [kind, fy]);
    return formatNumber(prefix, kind, fy, row.n);
}

module.exports = { nextNumber };
