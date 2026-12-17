-- Amount the invoice's Razorpay payment link was made for, so a changed balance gets a new link.
-- migrate.js splits on semicolons, so none may appear inside a string literal here.
ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS payment_link_amount DECIMAL(12,2) NULL DEFAULT NULL AFTER payment_link_url;
