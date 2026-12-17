const inr = (n) => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nl = (s) => esc(s).replace(/\r?\n/g, '<br>');

// Pure: invoice (from getInvoice) -> A4 HTML for the PDF.
function renderInvoiceHtml(inv, { paymentLinkUrl } = {}) {
    const s = inv.seller || {};
    const b = inv.bill_to || {};
    const title = inv.is_tax_invoice ? 'Tax Invoice' : 'Invoice';
    const td = 'padding:8px;border-bottom:1px solid #e2e8f0;';
    const row = (label, v, bold) => `<tr><td style="padding:4px 8px;text-align:right;${bold ? 'font-weight:700;' : ''}">${label}</td><td style="padding:4px 8px;text-align:right;width:130px;${bold ? 'font-weight:700;' : ''}">${inr(v)}</td></tr>`;
    const lines = inv.lines.map((l) => `<tr><td style="${td}">${esc(l.description)}</td><td style="${td}text-align:right">${esc(l.quantity)}</td><td style="${td}text-align:right">${inr(l.rate)}</td><td style="${td}text-align:right">${inr(l.amount)}</td></tr>`).join('');
    const tax = inv.is_tax_invoice
        ? [inv.cgst > 0 && row('CGST', inv.cgst), inv.sgst > 0 && row('SGST', inv.sgst), inv.igst > 0 && row('IGST', inv.igst)].filter(Boolean).join('')
        : '';
    const paid = inv.amount_paid > 0 || inv.amount_credited > 0
        ? row('Amount paid', inv.amount_paid) + (inv.amount_credited > 0 ? row('Credited', inv.amount_credited) : '') + row('Balance due', inv.balance, true)
        : '';
    const period = inv.period_start && inv.period_end ? `<br>Service period: ${esc(inv.period_start)} to ${esc(inv.period_end)}` : '';
    const pay = [
        paymentLinkUrl && `Pay online: <a href="${esc(paymentLinkUrl)}">${esc(paymentLinkUrl)}</a>`,
        s.bank_details && `Bank: ${nl(s.bank_details)}`,
        s.upi_id && `UPI: ${esc(s.upi_id)}`,
    ].filter(Boolean).join('<br>');
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)} ${esc(inv.number)}</title></head>
<body style="font-family:Arial,sans-serif;color:#1e293b;font-size:13px;margin:0;padding:32px;max-width:720px">
<h1 style="margin:0 0 16px">${title}</h1>
<table width="100%"><tr><td valign="top" style="width:50%">
<strong>${esc(s.legal_name)}</strong><br>${nl(s.address)}<br>${esc(s.state)}${s.state_code ? ` (${esc(s.state_code)})` : ''}${s.pan ? `<br>PAN: ${esc(s.pan)}` : ''}${s.gstin ? `<br>GSTIN: ${esc(s.gstin)}` : ''}
</td><td valign="top" style="text-align:right">
<strong>${esc(inv.number)}</strong><br>Date: ${esc(inv.invoice_date)}<br>Due: ${esc(inv.due_date)}${period}
</td></tr></table>
<p style="margin:20px 0 4px;color:#64748b">Bill to</p>
<strong>${esc(b.name)}</strong><br>${nl(b.address)}${b.state ? `<br>${esc(b.state)}${b.state_code ? ` (${esc(b.state_code)})` : ''}` : ''}${b.gstin ? `<br>GSTIN: ${esc(b.gstin)}` : ''}${b.email ? `<br>${esc(b.email)}` : ''}
<table width="100%" style="border-collapse:collapse;margin-top:20px">
<tr style="background:#f1f5f9"><th style="${td}text-align:left">Description</th><th style="${td}text-align:right">Qty</th><th style="${td}text-align:right">Rate</th><th style="${td}text-align:right">Amount</th></tr>${lines}</table>
<table style="margin-left:auto;margin-top:12px">${row('Subtotal', inv.subtotal)}${tax}${row('Total', inv.total, true)}${paid}</table>
${pay ? `<p style="margin-top:24px;padding:12px;background:#ecfdf5;border-radius:6px">${pay}</p>` : ''}
</body></html>`;
}

module.exports = { renderInvoiceHtml, inr, esc };
