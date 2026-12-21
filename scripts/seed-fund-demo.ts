// Seeds sample fund administration data: 3 funds at different stages, 8 investors and their commitments, capital
// calls (paid, partly paid / overdue, open), distributions, quarterly NAVs, and the org's leases mapped to funds.
// Usage: npm run seed:fund                         into "Demo Portfolio" (skips if the sample funds exist)
//        npm run seed:fund -- --org="Lease IQ"     into another organization (by name)
//        npm run seed:fund -- --reset              delete the sample funds and investors first, then recreate
// Only rows created by this script are reset (matched by the sample fund and investor names).
import 'dotenv/config';
import { db } from '../supabase/functions/api/lib/supabase.ts';
import { addMonths, today } from '../supabase/functions/api/lib/lease-terms.ts';
import { allocateProRata } from '../supabase/functions/api/lib/fund-accounts.ts';

const reset = process.argv.includes('--reset');
const orgName = process.argv.find((a) => a.startsWith('--org='))?.slice(6) || 'Demo Portfolio';

const M = 1_000_000;
const NOW = today();
const rel = (months: number) => addMonths(NOW, months);

const FUNDS = [
  {
    key: 'core', name: 'Harbor Core Real Estate Fund I', strategy: 'Core', vintage_year: 2021, inception_date: '2021-03-01',
    target_size: 150 * M, status: 'active', management_fee_pct: 1.25, carry_pct: 10, hurdle_pct: 7,
    notes: 'Stabilized office and retail assets in coastal gateway markets. Fully called; distributing quarterly income.',
  },
  {
    key: 'value', name: 'Meridian Value-Add Fund II', strategy: 'Value-add', vintage_year: 2023, inception_date: '2023-06-15',
    target_size: 250 * M, status: 'active', management_fee_pct: 1.5, carry_pct: 20, hurdle_pct: 8,
    notes: 'Repositioning of under-leased industrial and mixed-use properties. Investment period through 2027.',
  },
  {
    key: 'opp', name: 'Summit Opportunity Fund III', strategy: 'Opportunistic', vintage_year: 2026, inception_date: rel(-3),
    target_size: 300 * M, status: 'fundraising', management_fee_pct: 2, carry_pct: 20, hurdle_pct: 9,
    notes: 'First close held; second close targeted next quarter.',
  },
] as const;

const INVESTORS = [
  { key: 'pension', name: 'Golden Coast Teachers Pension', investor_type: 'pension', contact_name: 'Maria Okafor', email: 'm.okafor@gctp.example', phone: '+1 415 555 0142' },
  { key: 'endow', name: 'Northfield University Endowment', investor_type: 'endowment', contact_name: 'James Whitlock', email: 'jwhitlock@northfield.example', phone: '+1 617 555 0178' },
  { key: 'family', name: 'Alder Family Office', investor_type: 'family_office', contact_name: 'Priya Alder', email: 'priya@alderfo.example', phone: '+1 212 555 0193' },
  { key: 'insure', name: 'Keystone Mutual Insurance', investor_type: 'institution', contact_name: 'Daniel Brandt', email: 'dbrandt@keystonemutual.example', phone: '+1 312 555 0110' },
  { key: 'sovereign', name: 'Bluewater Sovereign Holdings', investor_type: 'institution', contact_name: 'Aisha Rahman', email: 'a.rahman@bluewater.example', phone: '+971 4 555 0101' },
  { key: 'fof', name: 'Riverside Real Assets Fund of Funds', investor_type: 'fund_of_funds', contact_name: 'Tom Lindqvist', email: 'tom@riversidefof.example', phone: '+44 20 5550 0166' },
  { key: 'gp', name: 'Harbor Capital Partners (GP)', investor_type: 'gp', contact_name: 'Sarah Chen', email: 'schen@harborcap.example', phone: '+1 415 555 0100' },
  { key: 'indiv', name: 'Elena Marsh', investor_type: 'individual', contact_name: 'Elena Marsh', email: 'elena.marsh@example.com', phone: '+1 650 555 0137' },
] as const;

type FundKey = (typeof FUNDS)[number]['key'];
type InvestorKey = (typeof INVESTORS)[number]['key'];

/** Commitments in millions, with the commitment date. */
const COMMITMENTS: Record<FundKey, { date: string; amounts: Partial<Record<InvestorKey, number>> }> = {
  core: { date: '2021-03-01', amounts: { pension: 40, endow: 25, insure: 30, family: 15, fof: 20, gp: 3, indiv: 2 } },
  value: { date: '2023-06-15', amounts: { pension: 60, sovereign: 75, endow: 30, fof: 35, family: 20, gp: 5 } },
  opp: { date: rel(-3), amounts: { sovereign: 80, pension: 50, insure: 25, gp: 6 } },
};

/** Capital calls in millions. paid: 'all' | 'none' | fraction of investors (largest first) that have paid. */
const CALLS: Record<FundKey, { call: string; due: string; amount: number; purpose: string; paid: 'all' | 'none' | number; notes?: string }[]> = {
  core: [
    { call: '2021-03-15', due: '2021-04-05', amount: 2.7, purpose: 'management_fee', paid: 'all', notes: 'Initial management fee and organizational costs.' },
    { call: '2021-05-10', due: '2021-05-31', amount: 38, purpose: 'investment', paid: 'all', notes: 'Acquisition of Harbor Point office tower.' },
    { call: '2021-11-02', due: '2021-11-23', amount: 32.5, purpose: 'investment', paid: 'all', notes: 'Bayfront retail center.' },
    { call: '2022-06-01', due: '2022-06-22', amount: 30, purpose: 'investment', paid: 'all' },
    { call: '2023-02-14', due: '2023-03-07', amount: 21.3, purpose: 'investment', paid: 'all', notes: 'Final acquisition; fund fully invested.' },
    { call: '2024-01-10', due: '2024-01-31', amount: 1.5, purpose: 'expenses', paid: 'all', notes: 'Capital improvements reserve.' },
  ],
  value: [
    { call: '2023-07-01', due: '2023-07-21', amount: 3.4, purpose: 'management_fee', paid: 'all' },
    { call: '2023-10-16', due: '2023-11-06', amount: 52, purpose: 'investment', paid: 'all', notes: 'Eastgate logistics portfolio (4 buildings).' },
    { call: '2024-09-03', due: '2024-09-24', amount: 41, purpose: 'investment', paid: 'all', notes: 'Riverside mixed-use redevelopment.' },
    { call: rel(-2), due: rel(-1), amount: 28.5, purpose: 'investment', paid: 0.6, notes: 'Tenant improvements and lease-up capex.' },
  ],
  opp: [
    { call: rel(0), due: rel(1), amount: 4.8, purpose: 'management_fee', paid: 'none', notes: 'First management fee call after first close.' },
  ],
};

/** Distributions in millions. */
const DISTRIBUTIONS: Record<FundKey, { date: string; amount: number; type: string; notes?: string }[]> = {
  core: [
    { date: '2022-07-15', amount: 2.1, type: 'income' },
    { date: '2023-01-15', amount: 3.4, type: 'income' },
    { date: '2023-07-14', amount: 3.6, type: 'income' },
    { date: '2024-01-16', amount: 3.8, type: 'income' },
    { date: '2024-07-15', amount: 3.9, type: 'income' },
    { date: '2025-01-15', amount: 4.1, type: 'income' },
    { date: '2025-04-30', amount: 22, type: 'return_of_capital', notes: 'Refinancing proceeds, Harbor Point office tower.' },
    { date: '2025-07-15', amount: 4.0, type: 'income' },
    { date: '2026-01-15', amount: 4.2, type: 'income' },
    { date: '2026-07-15', amount: 4.3, type: 'income' },
  ],
  value: [
    { date: '2025-03-31', amount: 2.5, type: 'income' },
    { date: '2025-12-31', amount: 6.0, type: 'capital_gain', notes: 'Sale of Eastgate building C.' },
  ],
  opp: [],
};

/** NAVs in millions: [as-of date, NAV]. */
const VALUATIONS: Record<FundKey, [string, number][]> = {
  core: [['2022-12-31', 112], ['2023-06-30', 121.5], ['2023-12-31', 128], ['2024-06-30', 131.2], ['2024-12-31', 136.4],
    ['2025-06-30', 118.9], ['2025-12-31', 124.6], ['2026-06-30', 129.8]],
  value: [['2023-12-31', 54.2], ['2024-06-30', 58.9], ['2024-12-31', 101.5], ['2025-06-30', 109.3], ['2025-12-31', 118.7], ['2026-06-30', 131.4]],
  opp: [],
};

const money = (millions: number) => Math.round(millions * M * 100) / 100;

async function must<T>(p: PromiseLike<{ data: T; error: { message: string } | null }>, what: string): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}

async function main() {
  const org = await must(db().from('organizations').select('id, name').eq('name', orgName).maybeSingle(), 'organization');
  if (!org) throw new Error(`Organization "${orgName}" not found. Pass --org="Exact name".`);
  const orgId = (org as { id: string }).id;
  const fundNames = FUNDS.map((f) => f.name);
  const investorNames = INVESTORS.map((i) => i.name);

  const existing = await must(db().from('funds').select('id').eq('org_id', orgId).in('name', fundNames), 'existing funds');
  if (existing?.length && !reset) {
    console.log(`Sample funds already exist in "${orgName}". Use --reset to recreate them.`);
    return;
  }
  if (reset) {
    // Funds cascade to commitments, calls, distributions, NAVs and lease mappings; then the sample investors.
    await must(db().from('funds').delete().eq('org_id', orgId).in('name', fundNames), 'delete funds');
    await must(db().from('fund_investors').delete().eq('org_id', orgId).in('name', investorNames), 'delete investors');
    console.log(`Removed the previous sample data from "${orgName}".`);
  }

  const funds = await must(db().from('funds').insert(FUNDS.map(({ key: _key, ...f }) => ({ ...f, org_id: orgId }))).select('id, name'), 'funds');
  const fundId = Object.fromEntries(FUNDS.map((f) => [f.key, (funds as { id: string; name: string }[]).find((r) => r.name === f.name)!.id])) as Record<FundKey, string>;

  const investors = await must(db().from('fund_investors').insert(INVESTORS.map(({ key: _key, ...i }) => ({ ...i, org_id: orgId }))).select('id, name'), 'investors');
  const investorId = Object.fromEntries(INVESTORS.map((i) => [i.key, (investors as { id: string; name: string }[]).find((r) => r.name === i.name)!.id])) as Record<InvestorKey, string>;

  let calls = 0, distributions = 0;
  for (const fund of FUNDS) {
    const { date, amounts } = COMMITMENTS[fund.key];
    const entries = Object.entries(amounts) as [InvestorKey, number][];
    await must(db().from('fund_commitments').insert(entries.map(([inv, amount]) => ({
      org_id: orgId, fund_id: fundId[fund.key], investor_id: investorId[inv], amount: money(amount), commitment_date: date,
    }))), `${fund.name} commitments`);
    const weights = entries.map(([inv, amount]) => ({ id: investorId[inv], weight: amount }));

    for (const [i, c] of CALLS[fund.key].entries()) {
      const call = await must(db().from('fund_capital_calls').insert({
        org_id: orgId, fund_id: fundId[fund.key], call_number: i + 1, call_date: c.call, due_date: c.due,
        amount: money(c.amount), purpose: c.purpose, notes: c.notes ?? null,
      }).select('id').single(), `${fund.name} call ${i + 1}`);
      const split = allocateProRata(money(c.amount), weights).sort((a, b) => b.amount - a.amount);
      const paidCount = c.paid === 'all' ? split.length : c.paid === 'none' ? 0 : Math.round(split.length * c.paid);
      // Paid a few days before the due date (today, if that's still ahead).
      const paidDate = c.due > NOW ? NOW : new Date(Date.parse(c.due) - 3 * 86_400_000).toISOString().slice(0, 10);
      await must(db().from('fund_call_allocations').insert(split.map((s, idx) => ({
        org_id: orgId, call_id: (call as { id: string }).id, investor_id: s.id, amount: s.amount,
        paid_amount: idx < paidCount ? s.amount : 0, paid_date: idx < paidCount ? paidDate : null,
      }))), `${fund.name} call ${i + 1} allocations`);
      calls++;
    }

    for (const [i, d] of DISTRIBUTIONS[fund.key].entries()) {
      const dist = await must(db().from('fund_distributions').insert({
        org_id: orgId, fund_id: fundId[fund.key], distribution_number: i + 1, distribution_date: d.date,
        amount: money(d.amount), distribution_type: d.type, notes: d.notes ?? null,
      }).select('id').single(), `${fund.name} distribution ${i + 1}`);
      await must(db().from('fund_distribution_allocations').insert(allocateProRata(money(d.amount), weights).map((s) => ({
        org_id: orgId, distribution_id: (dist as { id: string }).id, investor_id: s.id, amount: s.amount,
      }))), `${fund.name} distribution ${i + 1} allocations`);
      distributions++;
    }

    if (VALUATIONS[fund.key].length) {
      await must(db().from('fund_valuations').insert(VALUATIONS[fund.key].map(([asOf, nav]) => ({
        org_id: orgId, fund_id: fundId[fund.key], as_of_date: asOf, nav: money(nav), notes: 'Quarterly appraisal',
      }))), `${fund.name} NAVs`);
    }
  }

  // Map the org's unmapped leases: about half to the core fund, a third to the value-add fund, the rest unmapped.
  const leases = await must(db().from('leases').select('id').eq('org_id', orgId).order('created_at'), 'leases') as { id: string }[];
  const mapped = new Set((await must(db().from('fund_leases').select('lease_id').eq('org_id', orgId), 'fund leases') as { lease_id: string }[]).map((l) => l.lease_id));
  const free = leases.filter((l) => !mapped.has(l.id));
  const coreCount = Math.ceil(free.length / 2);
  const valueCount = Math.floor(free.length / 3);
  const links = [
    ...free.slice(0, coreCount).map((l) => ({ org_id: orgId, fund_id: fundId.core, lease_id: l.id })),
    ...free.slice(coreCount, coreCount + valueCount).map((l) => ({ org_id: orgId, fund_id: fundId.value, lease_id: l.id })),
  ];
  if (links.length) await must(db().from('fund_leases').insert(links), 'lease mapping');

  console.log(`Seeded "${orgName}": ${FUNDS.length} funds, ${INVESTORS.length} investors, ${calls} capital calls, ` +
    `${distributions} distributions, ${Object.values(VALUATIONS).flat().length} NAVs, ${links.length} of ${leases.length} leases mapped ` +
    `(${free.length - links.length} left unmapped).`);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
