// Pure money/date helpers. Dates are 'YYYY-MM-DD' strings; never parsed through local-time Date.
const DAY = 86400000;
const MONTHS = { monthly: 1, quarterly: 3, yearly: 12 };

const parts = (d) => d.split('-').map(Number);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const utc = (d) => { const [y, m, day] = parts(d); return Date.UTC(y, m - 1, day); };
const addDays = (d, n) => iso(utc(d) + n * DAY);

// Half-up on the decimal string, so 999.995 -> 1000 (x*100 in floating point gives 999.99).
function round2(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return NaN;
  const a = Math.abs(x);
  const s = String(a);
  // shortcut: exponent-form numbers (<1e-6 or >=1e21) use plain float rounding, fine at that scale
  const r = s.includes('e') ? Math.round(a * 100) / 100 : Math.round(Number(s + 'e2')) / 100;
  return x < 0 ? -r : r;
}

// Strict: plain digits with optional decimals only. Rejects '', '1,000', '₹5', NaN, <=0.
function parseAmount(v) {
  if (typeof v === 'string' ? !/^\d+(\.\d+)?$/.test(v.trim()) : typeof v !== 'number') return null;
  const n = round2(typeof v === 'string' ? v.trim() : v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function fyOf(date) {
  const [y, m] = parts(date);
  const start = m >= 4 ? y : y - 1;
  return `${String(start).slice(-2)}-${String(start + 1).slice(-2)}`;
}

function fyRange(fy) {
  const start = 2000 + Number(fy.slice(0, 2));
  return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

function formatNumber(prefix, kind, fy, n) {
  const p = kind === 'credit_note' ? `${prefix}-CN` : prefix;
  return `${p}/${fy}/${String(n).padStart(4, '0')}`;
}

function computeTotals(lines, ctx = {}) {
  const isTaxInvoice = !!(ctx.gstin && String(ctx.gstin).trim());
  const intra = String(ctx.sellerStateCode) === String(ctx.buyerStateCode);
  const out = lines.map((l) => {
    const amount = round2(Number(l.quantity) * Number(l.rate));
    const t = { amount, cgst: 0, sgst: 0, igst: 0 };
    if (isTaxInvoice) {
      const rate = Number(l.taxRate ?? 18);
      if (intra) { t.cgst = round2(amount * rate / 200); t.sgst = round2(amount * rate / 200); }
      else t.igst = round2(amount * rate / 100);
    }
    return t;
  });
  const sum = (k) => round2(out.reduce((s, l) => s + l[k], 0));
  const subtotal = sum('amount'), cgst = sum('cgst'), sgst = sum('sgst'), igst = sum('igst');
  return { lines: out, subtotal, cgst, sgst, igst, total: round2(subtotal + cgst + sgst + igst), isTaxInvoice };
}

function invoiceStatus({ status, total, paid, credited }) {
  if (status === 'draft' || status === 'void') return status;
  const settled = round2(Number(paid || 0) + Number(credited || 0));
  if (round2(Number(total) - settled) <= 0) return 'paid';
  return settled > 0 ? 'partially_paid' : 'issued';
}

function ageBucket(dueDate, today) {
  const late = Math.round((utc(today) - utc(dueDate)) / DAY);
  if (late <= 0) return 'current';
  if (late <= 30) return '0-30';
  if (late <= 60) return '31-60';
  if (late <= 90) return '61-90';
  return '90+';
}

// Shift whole months, clamping the day to the month length (anchor 31: 28 Feb, then 31 Mar).
function shiftMonths(date, months, anchorDay) {
  const [y, m] = parts(date);
  const t = y * 12 + (m - 1) + months;
  const ny = Math.floor(t / 12), nm = t % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return iso(Date.UTC(ny, nm, Math.min(anchorDay, last)));
}

function addCycle(date, cycle, anchorDay) {
  if (!MONTHS[cycle]) throw new Error(`Unknown cycle: ${cycle}`);
  return shiftMonths(date, MONTHS[cycle], anchorDay);
}

// anchorDay keeps periods contiguous when date was clamped (anchor 31 on 28 Feb).
function periodFor(date, cycle, timing, anchor = parts(date)[2]) {
  if (timing === 'arrears') return { start: shiftMonths(date, -MONTHS[cycle], anchor), end: addDays(date, -1) };
  return { start: date, end: addDays(addCycle(date, cycle, anchor), -1) };
}

module.exports = { round2, parseAmount, fyOf, fyRange, formatNumber, computeTotals, invoiceStatus, ageBucket, addCycle, addDays, periodFor };
