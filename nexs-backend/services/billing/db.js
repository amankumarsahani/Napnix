class BillingError extends Error {
    constructor(status, message, field, extra = {}) {
        super(message);
        this.status = status;
        this.field = field;
        this.extra = extra;
    }
}

async function withTx(pool, fn) {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const result = await fn(conn);
        await conn.commit();
        return result;
    } catch (e) {
        try { await conn.rollback(); } catch (_) { /* keep original error */ }
        throw e;
    } finally {
        conn.release();
    }
}

module.exports = { withTx, BillingError };
