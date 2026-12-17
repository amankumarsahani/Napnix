const path = require('path');
const { execFileSync } = require('child_process');
const mysql = require('mysql2/promise');

const NAME = process.env.BILLING_TEST_DB;
const skip = NAME ? false : 'BILLING_TEST_DB not set';

const SEED = {
    billing_legal_name: '', billing_address: '', billing_state: '', billing_state_code: '',
    billing_pan: '', billing_gstin: '', billing_bank_details: '', billing_upi_id: '',
    billing_invoice_prefix: 'NPX', billing_default_due_days: '7',
    billing_default_tax_rate: '18', billing_auto_reminder: '1',
};
const TABLES = ['receipt_allocations', 'receipts', 'credit_notes', 'invoice_items', 'invoices',
    'recurring_charges', 'billing_series', 'expense_audit_log', 'expenses', 'clients', 'tenants'];

let pool;
async function getDb() {
    if (pool) return pool;
    if (!/_test$/.test(NAME)) throw new Error(`Refusing to use DB "${NAME}": name must end in _test`);
    const conn = {
        host: process.env.DB_HOST, port: process.env.DB_PORT,
        user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    };
    const admin = await mysql.createConnection(conn);
    await admin.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
    await admin.query(`CREATE DATABASE \`${NAME}\``);
    await admin.end();
    // dummy secrets only in the child process; migrate.js reads config/database.js
    execFileSync('node', ['database/migrate.js'], {
        cwd: path.join(__dirname, '..', '..', '..'),
        env: { ...process.env, DB_NAME: NAME, JWT_SECRET: 'billing-test-dummy' },
        stdio: 'pipe',
    });
    pool = mysql.createPool({ ...conn, database: NAME, connectionLimit: 5 });
    return pool;
}

async function resetBilling(db) {
    await db.query('SET FOREIGN_KEY_CHECKS=0');
    for (const t of TABLES) await db.query(`TRUNCATE TABLE \`${t}\``);
    await db.query('SET FOREIGN_KEY_CHECKS=1');
    await db.query("DELETE FROM settings WHERE category='billing'");
    for (const [k, v] of Object.entries(SEED)) {
        await db.query("INSERT INTO settings (setting_key, setting_value, category) VALUES (?,?, 'billing')", [k, v]);
    }
    await db.query(`INSERT INTO plans (name, slug, price_monthly, price_yearly)
        VALUES ('Billing Test', 'billing-test', 1000, 10000)
        ON DUPLICATE KEY UPDATE price_monthly=VALUES(price_monthly)`);
    const [[plan]] = await db.query("SELECT id FROM plans WHERE slug='billing-test'");
    return { planId: plan.id };
}

async function closeDb() { if (pool) { await pool.end(); pool = null; } }

module.exports = { skip, getDb, resetBilling, closeDb };
