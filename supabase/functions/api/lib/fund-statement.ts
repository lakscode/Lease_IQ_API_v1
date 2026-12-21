// Quarterly investor statement PDF (pdf-lib, the page primitives of lib/pdf-report.ts). One statement per investor;
// several investors make one PDF with each statement starting on a new page and numbered on its own.
// Sections: capital account (quarter and inception to date), commitment, performance (net IRR, DPI, RVPI, TVPI),
// transactions in the quarter, and an "unaudited" note. Figures come from lib/fund-performance.ts investorStatement().
import type { rgb } from 'pdf-lib';
import {
  C, CONTENT_W, MARGIN, PAGE_W, createWriter, drawFooters, drawOrgHeader, ensure, fetchLogo, fmtDate, fmtMoney, heading,
  newPage, pdfSafe, text, type Writer,
} from './pdf-report.ts';
import type { InvestorStatement } from './fund-performance.ts';

export interface StatementPdfInput {
  org: { name: string; currency: string; logoUrl: string | null };
  fund: { name: string; strategy: string | null; vintage_year: number | null };
  statements: InvestorStatement[];
}

interface Cell { text: string; width: number; align?: 'left' | 'right'; bold?: boolean; color?: ReturnType<typeof rgb> }

/** One table row; widths are fractions of the content width. */
function row(w: Writer, cells: Cell[], opts: { size?: number; shade?: boolean; rule?: boolean } = {}): void {
  const size = opts.size ?? 9.5;
  const h = size * 1.9;
  ensure(w, h);
  if (opts.shade) w.page.drawRectangle({ x: MARGIN, y: w.y - h + 3, width: CONTENT_W, height: h, color: C.soft });
  let x = MARGIN + 6;
  const usable = CONTENT_W - 12;
  for (const cell of cells) {
    const width = usable * cell.width;
    const font = cell.bold ? w.bold : w.font;
    let s = pdfSafe(cell.text);
    while (s.length > 1 && font.widthOfTextAtSize(s, size) > width - 4) s = `${s.slice(0, -2)}…`;
    const tw = font.widthOfTextAtSize(s, size);
    const tx = cell.align === 'right' ? x + width - tw - 2 : x;
    w.page.drawText(s, { x: tx, y: w.y - size - 3, size, font, color: cell.color ?? C.text });
    x += width;
  }
  w.y -= h;
  if (opts.rule) w.page.drawLine({ start: { x: MARGIN, y: w.y + 2 }, end: { x: PAGE_W - MARGIN, y: w.y + 2 }, thickness: 0.5, color: C.border });
}

const pct = (v: number | null) => (v === null ? '-' : `${(v * 100).toFixed(2)}%`);
const multiple = (v: number | null) => (v === null ? '-' : `${v.toFixed(2)}x`);

function drawStatement(w: Writer, input: StatementPdfInput, s: InvestorStatement): void {
  const money = (v: number | null | undefined) => (v === null || v === undefined ? '-' : fmtMoney(v, input.org.currency));
  const q = s.quarter;

  text(w, 'Investor statement', { size: 9, color: C.muted });
  text(w, s.investor.name, { size: 20, bold: true, gap: 2 });
  text(w, `${input.fund.name}${input.fund.strategy ? ` · ${input.fund.strategy}` : ''}${input.fund.vintage_year ? ` · Vintage ${input.fund.vintage_year}` : ''}`, { size: 11, color: C.muted });
  text(w, `${q.label}: ${fmtDate(q.start)} - ${fmtDate(q.end)}   ·   Currency: ${input.org.currency}`, { size: 9.5, color: C.muted, gap: 2 });
  if (s.investor.contact_name || s.investor.email) {
    text(w, `Attention: ${[s.investor.contact_name, s.investor.email].filter(Boolean).join(' · ')}`, { size: 9, color: C.muted, gap: 4 });
  }

  // Capital account: this quarter and since inception.
  heading(w, 'Capital account');
  const a = s.activity;
  const itdContrib = s.closing?.paid_in ?? 0;
  const itdDist = s.closing?.distributed ?? 0;
  const itdChange = a.closing_value === null ? null : Math.round((a.closing_value - itdContrib + itdDist) * 100) / 100;
  row(w, [{ text: '', width: 0.5 }, { text: q.label, width: 0.25, align: 'right', bold: true, color: C.muted }, { text: 'Inception to date', width: 0.25, align: 'right', bold: true, color: C.muted }], { size: 8.5, rule: true });
  row(w, [{ text: 'Beginning value', width: 0.5 }, { text: money(a.opening_value), width: 0.25, align: 'right' }, { text: money(0), width: 0.25, align: 'right' }]);
  row(w, [{ text: 'Contributions (capital paid in)', width: 0.5 }, { text: money(a.contributions), width: 0.25, align: 'right' }, { text: money(itdContrib), width: 0.25, align: 'right' }]);
  row(w, [{ text: 'Distributions', width: 0.5 }, { text: money(-a.distributions), width: 0.25, align: 'right' }, { text: money(-itdDist), width: 0.25, align: 'right' }]);
  row(w, [{ text: 'Change in value', width: 0.5 }, { text: money(a.change_in_value), width: 0.25, align: 'right' }, { text: money(itdChange), width: 0.25, align: 'right' }], { rule: true });
  row(w, [{ text: 'Ending value (NAV share)', width: 0.5, bold: true }, { text: money(a.closing_value), width: 0.25, align: 'right', bold: true }, { text: money(a.closing_value), width: 0.25, align: 'right', bold: true }], { shade: true });
  const navNote = !s.navDate
    ? 'No net asset value has been recorded for the fund yet, so values are not available.'
    : a.valued_in_quarter
      ? `Values are your share of the fund's net asset value as of ${fmtDate(s.navDate)}.`
      : `No valuation was recorded in ${q.label}. The ending value uses the latest net asset value, as of ${fmtDate(s.navDate)}, ` +
        'so it does not yet reflect this quarter\'s cash flows, and the change in value for the quarter is not available.';
  text(w, navNote, { size: 8, color: C.muted, gap: 2 });

  // Commitment.
  heading(w, 'Commitment');
  const cl = s.closing;
  const pair = (l1: string, v1: string, l2: string, v2: string) =>
    row(w, [
      { text: l1, width: 0.25, color: C.muted }, { text: v1, width: 0.2, align: 'right' }, { text: '', width: 0.07 },
      { text: l2, width: 0.28, color: C.muted }, { text: v2, width: 0.2, align: 'right' },
    ]);
  pair('Commitment', money(cl?.commitment ?? 0), 'Ownership of commitments', cl ? `${cl.ownership_pct.toFixed(2)}%` : '-');
  pair('Called to date', money(cl?.called ?? 0), 'Paid in to date', money(cl?.paid_in ?? 0));
  pair('Uncalled commitment', money(cl?.uncalled ?? 0), 'Called, not yet paid', money(cl?.receivable ?? 0));

  // Performance.
  heading(w, 'Performance since inception');
  const p = s.performance;
  row(w, [
    { text: 'Net IRR', width: 0.25, color: C.muted }, { text: 'DPI', width: 0.25, color: C.muted },
    { text: 'RVPI', width: 0.25, color: C.muted }, { text: 'TVPI', width: 0.25, color: C.muted },
  ], { size: 8.5 });
  row(w, [
    { text: pct(p.irr), width: 0.25, bold: true }, { text: multiple(p.dpi), width: 0.25, bold: true },
    { text: multiple(p.rvpi), width: 0.25, bold: true }, { text: multiple(p.tvpi), width: 0.25, bold: true },
  ], { size: 13 });
  text(w, 'Net IRR: annualized return on your paid-in capital, distributions and ending value (XIRR). DPI: distributions / paid in. ' +
    'RVPI: ending value / paid in. TVPI: DPI + RVPI.', { size: 8, color: C.muted, gap: 2 });

  // Transactions.
  heading(w, `Transactions in ${q.label}`);
  if (!s.transactions.length) {
    text(w, 'No capital calls, payments or distributions this quarter.', { color: C.muted });
  } else {
    row(w, [{ text: 'Date', width: 0.18, bold: true, color: C.muted }, { text: 'Description', width: 0.57, bold: true, color: C.muted }, { text: 'Amount', width: 0.25, align: 'right', bold: true, color: C.muted }], { size: 8.5, rule: true });
    for (const t of s.transactions) {
      const amount = t.kind === 'distribution' ? t.amount : t.kind === 'payment' ? -t.amount : t.amount;
      row(w, [
        { text: fmtDate(t.date), width: 0.18 },
        { text: t.description + (t.kind === 'call' ? ' - amount called' : ''), width: 0.57 },
        { text: money(amount), width: 0.25, align: 'right', color: t.kind === 'call' ? C.muted : C.text },
      ]);
    }
    text(w, 'Payments are shown as negative (cash from you to the fund), distributions as positive. Calls show the amount requested.', { size: 8, color: C.muted, gap: 2 });
  }

  // Note.
  w.y -= 8;
  ensure(w, 40);
  text(w, `This statement is unaudited and was prepared by ${input.org.name} from the fund's records on ${fmtDate(new Date().toISOString().slice(0, 10))}. ` +
    'Please contact us with any questions.', { size: 8, color: C.muted });
}

export async function buildInvestorStatements(input: StatementPdfInput): Promise<Uint8Array> {
  const first = input.statements[0];
  const title = input.statements.length === 1 && first
    ? `Investor statement - ${first.investor.name} - ${input.fund.name} - ${first.quarter.label}`
    : `Investor statements - ${input.fund.name} - ${first?.quarter.label ?? ''}`;
  const w = await createWriter(title, '');
  const logo = await fetchLogo(w.doc, input.org.logoUrl);
  if (!input.statements.length) {
    await drawOrgHeader(w, input.org, logo);
    text(w, 'No investors with a commitment in this quarter.', { color: C.muted });
    w.footer = pdfSafe(`${input.org.name} · ${input.fund.name}`);
    drawFooters(w);
    return w.doc.save();
  }
  for (const [i, s] of input.statements.entries()) {
    if (i > 0) newPage(w);
    const startPage = w.doc.getPageCount() - 1;
    await drawOrgHeader(w, input.org, logo);
    drawStatement(w, input, s);
    w.footer = pdfSafe(`${input.org.name} · ${input.fund.name} · ${s.investor.name} · ${s.quarter.label} · Unaudited`);
    drawFooters(w, w.doc.getPages().slice(startPage));
  }
  return w.doc.save();
}
