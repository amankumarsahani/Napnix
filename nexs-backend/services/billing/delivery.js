const { round2 } = require('./money');
const { BillingError } = require('./db');
const { getInvoice } = require('./invoices');
const { today } = require('../../utils/businessClock');

const SENDABLE = ['issued', 'partially_paid'];
const inr = (n) => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const clip = (m) => String(m).slice(0, 500);
const ourEmail = () => process.env.SMTP_FROM_EMAIL || process.env.ZOHO_FROM_EMAIL || process.env.SMTP_USER || 'support@napnix.in';

function defaultDeps() {
    const DocumentTemplateModel = require('../../models/document-template.model');
    return {
        pool: require('../../config/database').pool,
        razorpay: require('../razorpay.service'),
        pdf: require('../pdf.service'),
        email: require('../email.service'),
        templates: {
            findBySlug: (s) => DocumentTemplateModel.findBySlug(s),
            renderTemplate: (c, v) => DocumentTemplateModel.renderTemplate(c, v),
        },
    };
}

async function loadSendable(deps, id) {
    const invoice = await getInvoice(deps.pool, id);
    if (!SENDABLE.includes(invoice.status)) throw new BillingError(409, 'Only issued invoices can be sent');
    return invoice;
}

async function linkFor(deps, invoice) {
    // shortcut: an existing link is reused unless the invoice is partially paid (the amount may have changed); no amount is stored with the link.
    if (invoice.payment_link_url && invoice.status !== 'partially_paid') return invoice.payment_link_url;
    const link = await deps.razorpay.createAmountPaymentLink({
        amount: invoice.balance,
        description: `Invoice ${invoice.number}`,
        customer: { name: invoice.bill_to?.name, email: invoice.bill_to?.email, contact: invoice.bill_to?.phone },
        notes: { invoice_id: invoice.id, client_id: invoice.client_id, tenant_id: invoice.tenant_id, source: 'billing_invoice' },
    });
    await deps.pool.query('UPDATE invoices SET payment_link_id=?, payment_link_url=? WHERE id=?', [link.id, link.short_url, invoice.id]);
    invoice.payment_link_url = link.short_url;
    return link.short_url;
}

async function ensurePaymentLink(deps, invoiceId) {
    return linkFor(deps, await loadSendable(deps, invoiceId));
}

async function renderPdf(deps, inv, link) {
    const s = inv.seller || {};
    const b = inv.bill_to || {};
    const tax = round2(inv.cgst + inv.sgst + inv.igst);
    const one = inv.lines.length === 1 ? inv.lines[0] : null;
    const rates = [...new Set(inv.lines.map((l) => l.tax_rate))];
    const pay = [link && `Pay online: ${link}`, s.bank_details && `Bank: ${s.bank_details}`, s.upi_id && `UPI: ${s.upi_id}`].filter(Boolean);
    const vars = {
        title: inv.is_tax_invoice ? 'Tax Invoice' : 'Invoice',
        invoice_number: inv.number,
        invoice_date: inv.invoice_date,
        due_date: inv.due_date,
        our_address: `${s.legal_name || 'Napnix'}, ${s.address || ''}`,
        our_email: ourEmail(),
        contact_name: b.name,
        company_name: [b.address, b.gstin && `GSTIN ${b.gstin}`].filter(Boolean).join(', '),
        client_email: b.email,
        item_description: inv.lines.map((l) => esc(l.description)).join('<br>'),
        quantity: one ? String(one.quantity) : '',
        rate: one ? inr(one.rate) : '',
        amount: inr(inv.subtotal),
        subtotal: inr(inv.subtotal),
        // shortcut: the stored template always has a tax row, so non-tax invoices show 0.00 there; remove when the template is edited.
        tax_rate: inv.is_tax_invoice ? rates.map((r) => `${r}%`).join(', ') : '0%',
        tax_amount: inr(inv.is_tax_invoice ? tax : 0),
        total_amount: inr(inv.total),
        payment_instructions: pay.join(' | '),
    };
    const tpl = await deps.templates.findBySlug('invoice');
    if (!tpl) throw new Error('Invoice template not found');
    return deps.pdf.generateFromHtml(deps.templates.renderTemplate(tpl.content, vars));
}

function emailHtml(heading, intro, rows, link) {
    const items = rows.map((r) => `<tr><td style="padding:6px 0">${esc(r.number)} (due ${esc(r.due_date)})</td><td style="padding:6px 0;text-align:right">Rs. ${inr(r.balance)}</td></tr>`).join('');
    return `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;background:#f1f5f9;padding:24px">
<div style="max-width:560px;margin:auto;background:#fff;padding:24px;border-radius:8px">
<h2 style="margin-top:0">${esc(heading)}</h2><p>${intro}</p>
<table width="100%" style="border-collapse:collapse">${items}</table>
${link ? `<p><a href="${esc(link)}" style="background:#4f46e5;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Pay now</a></p>` : ''}
<p style="color:#64748b;font-size:13px">Napnix | ${esc(ourEmail())}</p></div></body></html>`;
}

async function sendInvoice(deps, invoiceId) {
    const inv = await loadSendable(deps, invoiceId);
    const fail = async (msg) => {
        await deps.pool.query('UPDATE invoices SET send_error=? WHERE id=?', [clip(msg), invoiceId]);
        return { send_error: clip(msg), payment_link_url: inv.payment_link_url || null };
    };
    const to = inv.bill_to?.email;
    if (!to) return fail('Customer has no email');

    let link = null;
    let linkError = null;
    try { link = await linkFor(deps, inv); } catch (e) { linkError = `Payment link failed: ${e.message}`; }
    try {
        const pdf = await renderPdf(deps, inv, link);
        const title = inv.is_tax_invoice ? 'Tax Invoice' : 'Invoice';
        await deps.email.sendEmail({
            to,
            subject: `Invoice ${inv.number} - Napnix`,
            html: emailHtml(`${title} ${inv.number}`,
                `Hello ${esc(inv.bill_to.name)}, please find your invoice for Rs. ${inr(inv.balance)} attached. Due date: ${esc(inv.due_date)}.`,
                [inv], link),
            attachments: [{ filename: `${inv.number.replace(/\//g, '-')}.pdf`, content: pdf, contentType: 'application/pdf' }],
        });
    } catch (e) {
        return fail(`Send failed: ${e.message}`);
    }
    await deps.pool.query('UPDATE invoices SET sent_at=NOW(), send_error=? WHERE id=?', [linkError && clip(linkError), invoiceId]);
    const [[{ sent_at }]] = await deps.pool.query('SELECT sent_at FROM invoices WHERE id=?', [invoiceId]);
    return { sent_at, ...(linkError && { send_error: clip(linkError) }), payment_link_url: link };
}

async function sendReminder(deps, clientId) {
    const [ids] = await deps.pool.query(
        `SELECT id FROM invoices WHERE client_id=? AND status IN ('issued','partially_paid') AND balance>0 AND due_date < ? ORDER BY due_date, id`,
        [clientId, today()]);
    if (!ids.length) return { sent: false, invoices: 0 };
    const invs = [];
    for (const { id } of ids) invs.push(await getInvoice(deps.pool, id));
    const to = invs[0].bill_to?.email;
    if (!to) return { sent: false, invoices: invs.length };
    let link = null;
    // one invoice: its own link; several: no single amount fits, so no link
    if (invs.length === 1) { try { link = await linkFor(deps, invs[0]); } catch (_) { /* reminder goes without a link */ } }
    const total = round2(invs.reduce((s, i) => s + i.balance, 0));
    try {
        await deps.email.sendEmail({
            to,
            subject: 'Payment reminder - Napnix',
            html: emailHtml('Payment reminder',
                `Hello ${esc(invs[0].bill_to.name)}, the following invoice(s) are overdue. Total outstanding: Rs. ${inr(total)}.`, invs, link),
        });
    } catch (_) {
        return { sent: false, invoices: invs.length };
    }
    await deps.pool.query('UPDATE invoices SET reminder_sent_at=NOW() WHERE id IN (?)', [invs.map((i) => i.id)]);
    return { sent: true, invoices: invs.length };
}

module.exports = { sendInvoice, ensurePaymentLink, sendReminder, defaultDeps };
