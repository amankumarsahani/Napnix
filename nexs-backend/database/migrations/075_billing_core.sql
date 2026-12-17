-- Admin billing core (spec: docs/superpowers/specs/admin-billing.md, Data).
-- migrate.js splits on ';' and records the file, so it runs once; statements are still rerun-safe.

ALTER TABLE clients
    ADD COLUMN IF NOT EXISTS tenant_id INT NULL DEFAULT NULL UNIQUE,
    ADD COLUMN IF NOT EXISTS billing_name VARCHAR(255) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS billing_address TEXT DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS state VARCHAR(50) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS state_code CHAR(2) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS gstin VARCHAR(15) DEFAULT NULL;

ALTER TABLE clients
    ADD FOREIGN KEY IF NOT EXISTS fk_clients_tenant (tenant_id) REFERENCES tenants(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS recurring_charges (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    tenant_id INT NULL,
    description VARCHAR(500) NOT NULL,
    revenue_line ENUM('crm_subscription','ads_management','web_services','other') NOT NULL DEFAULT 'other',
    amount DECIMAL(12,2) NOT NULL,
    cycle ENUM('monthly','quarterly','yearly') NOT NULL DEFAULT 'monthly',
    timing ENUM('advance','arrears') NOT NULL DEFAULT 'arrears',
    anchor_day TINYINT NOT NULL DEFAULT 1,
    next_invoice_date DATE NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_by INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_rc_due (active, next_invoice_date),
    CONSTRAINT fk_rc_client FOREIGN KEY (client_id) REFERENCES clients(id),
    CONSTRAINT fk_rc_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS billing_series (
    kind ENUM('invoice','credit_note') NOT NULL,
    fy CHAR(5) NOT NULL,
    next_no INT NOT NULL DEFAULT 1,
    PRIMARY KEY (kind, fy)
);

CREATE TABLE IF NOT EXISTS invoices (
    id INT AUTO_INCREMENT PRIMARY KEY,
    number VARCHAR(30) NULL UNIQUE,
    client_id INT NOT NULL,
    tenant_id INT NULL,
    recurring_charge_id INT NULL,
    status ENUM('draft','issued','partially_paid','paid','void') NOT NULL DEFAULT 'draft',
    invoice_date DATE NULL,
    due_date DATE NULL,
    period_start DATE NULL,
    period_end DATE NULL,
    is_tax_invoice TINYINT(1) NOT NULL DEFAULT 0,
    seller JSON NULL,
    bill_to JSON NULL,
    subtotal DECIMAL(12,2) NOT NULL DEFAULT 0,
    cgst DECIMAL(12,2) NOT NULL DEFAULT 0,
    sgst DECIMAL(12,2) NOT NULL DEFAULT 0,
    igst DECIMAL(12,2) NOT NULL DEFAULT 0,
    total DECIMAL(12,2) NOT NULL DEFAULT 0,
    amount_paid DECIMAL(12,2) NOT NULL DEFAULT 0,
    amount_credited DECIMAL(12,2) NOT NULL DEFAULT 0,
    balance DECIMAL(12,2) NOT NULL DEFAULT 0,
    notes TEXT NULL,
    payment_link_id VARCHAR(100) NULL,
    payment_link_url VARCHAR(500) NULL,
    sent_at DATETIME NULL,
    send_error VARCHAR(500) NULL,
    reminder_sent_at DATETIME NULL,
    voided_at DATETIME NULL,
    void_reason VARCHAR(500) NULL,
    created_by INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_inv_charge_period (recurring_charge_id, period_start),
    INDEX idx_inv_client_status (client_id, status),
    INDEX idx_inv_status_due (status, due_date),
    CONSTRAINT fk_inv_client FOREIGN KEY (client_id) REFERENCES clients(id)
);

CREATE TABLE IF NOT EXISTS invoice_items (
    id INT AUTO_INCREMENT PRIMARY KEY,
    invoice_id INT NOT NULL,
    sort INT NOT NULL DEFAULT 0,
    description VARCHAR(500) NOT NULL,
    revenue_line ENUM('crm_subscription','ads_management','web_services','other') NOT NULL DEFAULT 'other',
    quantity DECIMAL(10,2) NOT NULL DEFAULT 1,
    rate DECIMAL(12,2) NOT NULL DEFAULT 0,
    amount DECIMAL(12,2) NOT NULL DEFAULT 0,
    tax_rate DECIMAL(5,2) NOT NULL DEFAULT 0,
    cgst DECIMAL(12,2) NOT NULL DEFAULT 0,
    sgst DECIMAL(12,2) NOT NULL DEFAULT 0,
    igst DECIMAL(12,2) NOT NULL DEFAULT 0,
    CONSTRAINT fk_ii_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS credit_notes (
    id INT AUTO_INCREMENT PRIMARY KEY,
    number VARCHAR(30) NOT NULL UNIQUE,
    invoice_id INT NOT NULL,
    client_id INT NOT NULL,
    note_date DATE NOT NULL,
    reason VARCHAR(500) NULL,
    taxable DECIMAL(12,2) NOT NULL DEFAULT 0,
    cgst DECIMAL(12,2) NOT NULL DEFAULT 0,
    sgst DECIMAL(12,2) NOT NULL DEFAULT 0,
    igst DECIMAL(12,2) NOT NULL DEFAULT 0,
    total DECIMAL(12,2) NOT NULL DEFAULT 0,
    created_by INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_cn_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id)
);

CREATE TABLE IF NOT EXISTS receipts (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    received_on DATE NOT NULL,
    amount DECIMAL(12,2) NOT NULL,
    method ENUM('upi','cash','bank_transfer','card','razorpay','other') NOT NULL DEFAULT 'other',
    reference VARCHAR(255) NULL,
    razorpay_payment_id VARCHAR(100) NULL UNIQUE,
    idempotency_key VARCHAR(100) NULL UNIQUE,
    is_legacy TINYINT(1) NOT NULL DEFAULT 0,
    revenue_line ENUM('crm_subscription','ads_management','web_services','other') NULL,
    notes TEXT NULL,
    voided_at DATETIME NULL,
    created_by INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_rcpt_client (client_id, received_on),
    CONSTRAINT fk_rcpt_client FOREIGN KEY (client_id) REFERENCES clients(id)
);

CREATE TABLE IF NOT EXISTS receipt_allocations (
    id INT AUTO_INCREMENT PRIMARY KEY,
    receipt_id INT NOT NULL,
    invoice_id INT NOT NULL,
    amount DECIMAL(12,2) NOT NULL,
    UNIQUE KEY uq_alloc (receipt_id, invoice_id),
    CONSTRAINT fk_alloc_receipt FOREIGN KEY (receipt_id) REFERENCES receipts(id),
    CONSTRAINT fk_alloc_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id)
);

ALTER TABLE expenses
    MODIFY COLUMN type ENUM('expense','deposit','capital') NOT NULL DEFAULT 'expense',
    ADD COLUMN IF NOT EXISTS client_id INT NULL DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS source_type ENUM('receipt') NULL DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS source_id INT NULL DEFAULT NULL,
    ADD UNIQUE INDEX IF NOT EXISTS uq_exp_source (source_type, source_id, type);

INSERT IGNORE INTO settings (setting_key, setting_value, category) VALUES
('billing_legal_name', '', 'billing'),
('billing_address', '', 'billing'),
('billing_state', '', 'billing'),
('billing_state_code', '', 'billing'),
('billing_pan', '', 'billing'),
('billing_gstin', '', 'billing'),
('billing_bank_details', '', 'billing'),
('billing_upi_id', '', 'billing'),
('billing_invoice_prefix', 'NPX', 'billing'),
('billing_default_due_days', '7', 'billing'),
('billing_default_tax_rate', '18', 'billing'),
('billing_auto_reminder', '1', 'billing');
