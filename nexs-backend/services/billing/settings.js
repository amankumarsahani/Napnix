const { BillingError } = require('./db');

// Stored as settings rows `billing_<key>`, category 'billing'.
const DEFAULTS = {
    legal_name: '', address: '', state: '', state_code: '', pan: '', gstin: '',
    bank_details: '', upi_id: '', invoice_prefix: 'NPX', default_due_days: 7, default_tax_rate: 18, auto_reminder: true,
};
const KEYS = Object.keys(DEFAULTS);

async function loadSettings(db) {
    const [rows] = await db.query("SELECT setting_key, setting_value FROM settings WHERE setting_key LIKE 'billing\\_%'");
    const s = { ...DEFAULTS };
    for (const r of rows) {
        const k = r.setting_key.slice('billing_'.length);
        if (!KEYS.includes(k)) continue;
        const v = r.setting_value == null ? '' : String(r.setting_value).trim();
        if (k === 'default_due_days' || k === 'default_tax_rate') { if (v !== '' && Number.isFinite(Number(v))) s[k] = Number(v); }
        else if (k === 'auto_reminder') s[k] = v !== '0' && v !== '' && v !== 'false';
        else if (k === 'invoice_prefix') s[k] = v || DEFAULTS.invoice_prefix;
        else s[k] = v;
    }
    return s;
}

const CHECKS = {
    state_code: [/^(\d{2})?$/, 'State code must be 2 digits'],
    gstin: [/^([0-9A-Z]{15})?$/, 'GSTIN must be 15 letters or digits'],
    invoice_prefix: [/^[A-Za-z0-9-]{1,10}$/, 'Prefix: 1-10 letters, digits or -'],
};

async function saveSettings(db, patch = {}) {
    for (const [k, raw] of Object.entries(patch)) {
        if (!KEYS.includes(k) || raw === undefined) continue;
        let v = raw == null ? '' : String(raw).trim();
        if (k === 'gstin') v = v.toUpperCase();
        if (CHECKS[k] && !CHECKS[k][0].test(v)) throw new BillingError(400, CHECKS[k][1], k);
        if (k === 'default_due_days' && !/^\d{1,3}$/.test(v)) throw new BillingError(400, 'Due days must be a whole number', k);
        if (k === 'default_tax_rate' && !(/^\d+(\.\d+)?$/.test(v) && Number(v) <= 100)) throw new BillingError(400, 'Tax rate must be 0-100', k);
        if (k === 'auto_reminder') v = raw === true || v === '1' || v === 'true' ? '1' : '0';
        await db.query(
            `INSERT INTO settings (setting_key, setting_value, category) VALUES (?,?,'billing')
             ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)`, [`billing_${k}`, v]);
    }
    return loadSettings(db);
}

module.exports = { loadSettings, saveSettings };
