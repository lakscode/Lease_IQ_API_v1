// Fund performance: net IRR (XIRR) for a fund or one investor, fund data "as of" a date, and the figures of a
// quarterly investor statement. Pure functions over FundData (lib/fund-accounts.ts); nothing is stored.
//
// Cash flows are from the investors' side: capital paid in is negative on its paid date (the call date when no paid
// date was recorded), distributions are positive on their date, and the NAV (the investor's NAV share, or the
// fund's NAV) is a final positive flow on the NAV date. IRR is annual, actual/365, like Excel's XIRR. It is null
// when it can't be computed: no NAV and no distributions, flows all one sign, or less than one day of history.
import { capitalAccounts, latestValuation, type CapitalAccount, type FundData } from './fund-accounts.ts';

export interface CashFlow { date: string; amount: number }

const DAY_MS = 86_400_000;
const toTime = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Annual internal rate of return of dated cash flows (XIRR). Returns a fraction (0.12 = 12%) or null. */
export function xirr(flows: CashFlow[]): number | null {
  const cf = flows.filter((f) => Number.isFinite(f.amount) && Math.abs(f.amount) >= 0.005);
  if (!cf.some((f) => f.amount < 0) || !cf.some((f) => f.amount > 0)) return null;
  const t0 = Math.min(...cf.map((f) => toTime(f.date)));
  const years = cf.map((f) => (toTime(f.date) - t0) / DAY_MS / 365);
  if (Math.max(...years) < 1 / 365) return null;
  const npv = (r: number) => cf.reduce((s, f, i) => s + f.amount / Math.pow(1 + r, years[i]), 0);
  const dnpv = (r: number) => cf.reduce((s, f, i) => s - (years[i] * f.amount) / Math.pow(1 + r, years[i] + 1), 0);

  // Newton's method from 10%, then bisection if it doesn't settle.
  let r = 0.1;
  for (let i = 0; i < 100; i++) {
    const v = npv(r);
    const d = dnpv(r);
    if (!Number.isFinite(v) || !Number.isFinite(d) || d === 0) break;
    const next = r - v / d;
    if (!Number.isFinite(next) || next <= -0.999999) break;
    if (Math.abs(next - r) < 1e-10) return next;
    r = next;
  }
  let lo = -0.9999;
  let hi = 1;
  while (npv(hi) > 0 && hi < 1e6) hi *= 2;   // NPV falls as the rate rises (outflows first)
  if (Math.sign(npv(lo)) === Math.sign(npv(hi))) return null;
  for (let i = 0; i < 300; i++) {
    const mid = (lo + hi) / 2;
    const v = npv(mid);
    if (Math.abs(v) < 1e-7 || hi - lo < 1e-12) return mid;
    if (Math.sign(v) === Math.sign(npv(lo))) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Fund data as it stood at the end of `asOf` (YYYY-MM-DD): commitments, calls, distributions and NAVs dated after it
 * are left out, and payments are counted only if paid by then. A call allocation keeps one paid amount and date, so
 * a payment recorded after `asOf` counts as unpaid then, even if part of it was paid earlier.
 */
export function fundDataAsOf(data: FundData, asOf: string): FundData {
  const calls = data.calls.filter((c) => c.call_date <= asOf);
  const callIds = new Set(calls.map((c) => c.id));
  const callDate = new Map(calls.map((c) => [c.id, c.call_date]));
  const distributions = data.distributions.filter((d) => d.distribution_date <= asOf);
  const distIds = new Set(distributions.map((d) => d.id));
  return {
    ...data,
    commitments: data.commitments.filter((c) => !c.commitment_date || c.commitment_date <= asOf),
    calls,
    callAllocations: data.callAllocations
      .filter((a) => callIds.has(a.call_id))
      .map((a) => ((a.paid_date ?? callDate.get(a.call_id) ?? '') <= asOf ? a : { ...a, paid_amount: 0, paid_date: null })),
    distributions,
    distributionAllocations: data.distributionAllocations.filter((a) => distIds.has(a.distribution_id)),
    valuations: data.valuations.filter((v) => v.as_of_date <= asOf),
  };
}

/** Cash flows of one investor (or all investors when investorId is null) in a fund, ending with the NAV. */
export function cashFlows(data: FundData, fundId: string, investorId: string | null): CashFlow[] {
  const calls = new Map(data.calls.filter((c) => c.fund_id === fundId).map((c) => [c.id, c]));
  const dists = new Map(data.distributions.filter((d) => d.fund_id === fundId).map((d) => [d.id, d]));
  const flows: CashFlow[] = [];
  for (const a of data.callAllocations) {
    const call = calls.get(a.call_id);
    if (!call || a.paid_amount <= 0 || (investorId && a.investor_id !== investorId)) continue;
    flows.push({ date: a.paid_date ?? call.call_date, amount: -a.paid_amount });
  }
  for (const a of data.distributionAllocations) {
    const d = dists.get(a.distribution_id);
    if (!d || (investorId && a.investor_id !== investorId)) continue;
    flows.push({ date: d.distribution_date, amount: a.amount });
  }
  const valuation = latestValuation(data, fundId);
  if (valuation) {
    const nav = investorId
      ? capitalAccounts(data, fundId).find((acc) => acc.investor_id === investorId)?.nav_share ?? null
      : valuation.nav;
    // The NAV can't be dated before the last flow it reflects.
    const lastFlow = flows.reduce((m, f) => (f.date > m ? f.date : m), valuation.as_of_date);
    if (nav && nav > 0) flows.push({ date: lastFlow, amount: nav });
  }
  return flows.sort((a, b) => a.date.localeCompare(b.date));
}

/** Net IRR of a fund (investorId null) or of one investor, rounded to 0.01% (as a fraction). */
export function netIrr(data: FundData, fundId: string, investorId: string | null): number | null {
  const r = xirr(cashFlows(data, fundId, investorId));
  return r === null ? null : Math.round(r * 10000) / 10000;
}

// ---- Quarters ----------------------------------------------------------------------------------

export interface Quarter { key: string; label: string; start: string; end: string; previousEnd: string }

const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** "2026-Q3" → its dates; null if malformed. */
export function parseQuarter(key: string | null | undefined): Quarter | null {
  const m = /^(\d{4})-Q([1-4])$/.exec(key ?? '');
  if (!m) return null;
  const y = Number(m[1]);
  const q = Number(m[2]);
  const startMonth = (q - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  const prevY = q === 1 ? y - 1 : y;
  const prevM = q === 1 ? 12 : startMonth - 1;
  return {
    key: `${y}-Q${q}`,
    label: `Q${q} ${y}`,
    start: iso(y, startMonth, 1),
    end: iso(y, endMonth, lastDay(y, endMonth)),
    previousEnd: iso(prevY, prevM, lastDay(prevY, prevM)),
  };
}

/** The last completed quarter before `today` (statements are normally for a finished quarter). */
export function lastCompletedQuarter(today: string): string {
  const y = Number(today.slice(0, 4));
  const q = Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1;
  return q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
}

// ---- Investor statement ------------------------------------------------------------------------

export interface StatementTransaction { date: string; kind: 'call' | 'payment' | 'distribution'; description: string; amount: number }

export interface InvestorStatement {
  quarter: Quarter;
  investor: { id: string; name: string; contact_name: string | null; email: string | null };
  /** Capital account at the end of the quarter, and at the end of the previous one (null if no commitment yet). */
  closing: CapitalAccount | null;
  opening: CapitalAccount | null;
  /** NAV the shares are based on (latest valuation on or before each date). */
  navDate: string | null;
  openingNavDate: string | null;
  activity: {
    opening_value: number | null;     // NAV share at the start of the quarter
    contributions: number;            // capital paid in during the quarter
    distributions: number;
    /** closing − opening − contributions + distributions; null without a valuation dated in the quarter, since the
     *  closing value would then be the previous valuation and the quarter's cash flows would show as gains or losses. */
    change_in_value: number | null;
    closing_value: number | null;
    /** A NAV was recorded with a date inside the quarter. */
    valued_in_quarter: boolean;
  };
  performance: { dpi: number | null; rvpi: number | null; tvpi: number | null; irr: number | null };
  transactions: StatementTransaction[];
}

const ratio = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) / 100 : null);

export function investorStatement(data: FundData, fundId: string, investorId: string, quarterKey: string): InvestorStatement {
  const quarter = parseQuarter(quarterKey);
  if (!quarter) throw new Error(`Invalid quarter "${quarterKey}"`);
  const atEnd = fundDataAsOf(data, quarter.end);
  const atStart = fundDataAsOf(data, quarter.previousEnd);
  const closing = capitalAccounts(atEnd, fundId).find((a) => a.investor_id === investorId) ?? null;
  const opening = capitalAccounts(atStart, fundId).find((a) => a.investor_id === investorId) ?? null;

  const contributions = round2((closing?.paid_in ?? 0) - (opening?.paid_in ?? 0));
  const distributions = round2((closing?.distributed ?? 0) - (opening?.distributed ?? 0));
  const openingValue = opening?.nav_share ?? (opening ? null : 0);
  const closingValue = closing?.nav_share ?? null;
  const navDate = latestValuation(atEnd, fundId)?.as_of_date ?? null;
  const valuedInQuarter = Boolean(navDate && navDate >= quarter.start);
  const change = closingValue === null || openingValue === null || !valuedInQuarter ? null : round2(closingValue - openingValue - contributions + distributions);

  // Transactions dated in the quarter.
  const inQuarter = (d: string | null) => Boolean(d && d >= quarter.start && d <= quarter.end);
  const transactions: StatementTransaction[] = [];
  const calls = new Map(data.calls.filter((c) => c.fund_id === fundId).map((c) => [c.id, c]));
  for (const a of data.callAllocations) {
    const call = calls.get(a.call_id);
    if (!call || a.investor_id !== investorId) continue;
    const purpose = call.purpose.replace(/_/g, ' ');
    if (inQuarter(call.call_date)) transactions.push({ date: call.call_date, kind: 'call', description: `Capital call #${call.call_number} (${purpose})`, amount: a.amount });
    const paidOn = a.paid_date ?? (a.paid_amount > 0 ? call.call_date : null);
    if (a.paid_amount > 0 && inQuarter(paidOn)) transactions.push({ date: paidOn!, kind: 'payment', description: `Payment for capital call #${call.call_number}`, amount: a.paid_amount });
  }
  const dists = new Map(data.distributions.filter((d) => d.fund_id === fundId).map((d) => [d.id, d]));
  for (const a of data.distributionAllocations) {
    const d = dists.get(a.distribution_id);
    if (!d || a.investor_id !== investorId || !inQuarter(d.distribution_date)) continue;
    transactions.push({ date: d.distribution_date, kind: 'distribution', description: `Distribution #${d.distribution_number} (${d.distribution_type.replace(/_/g, ' ')})`, amount: a.amount });
  }
  transactions.sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));

  const inv = data.investors.find((i) => i.id === investorId);
  const paidIn = closing?.paid_in ?? 0;
  const dpi = ratio(closing?.distributed ?? 0, paidIn);
  const rvpi = closingValue === null ? null : ratio(closingValue, paidIn);
  return {
    quarter,
    investor: { id: investorId, name: inv?.name ?? '—', contact_name: inv?.contact_name ?? null, email: inv?.email ?? null },
    closing,
    opening,
    navDate,
    openingNavDate: latestValuation(atStart, fundId)?.as_of_date ?? null,
    activity: { opening_value: openingValue, contributions, distributions, change_in_value: change, closing_value: closingValue, valued_in_quarter: valuedInQuarter },
    performance: { dpi, rvpi, tvpi: dpi === null ? null : round2(dpi + (rvpi ?? 0)), irr: netIrr(atEnd, fundId, investorId) },
    transactions,
  };
}
