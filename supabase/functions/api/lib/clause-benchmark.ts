// Clause benchmark: a lease × feature matrix for the portfolio ("which leases have co-tenancy, uncapped CAM, or no
// radius restriction?"). GET /api/portfolio/clauses.
//
// A feature is found by any of three kinds of evidence, in this order:
//   clause    a classified clause of a matching type, in either taxonomy: the standard CLAUSE_TYPES (Claude, OpenAI,
//             gateway) or lease_clauses.json (SVM, LangChain, Llama). User-marked clauses count in both.
//   term      an abstract term of the lease as amended (renewal options, guarantor, security deposit, ...)
//   insights  the lease review's CAM terms (cap percent) — for the CAM cap feature only
// Cell states: 'yes' (found), 'no' (looked and not found), 'unknown' (nothing to go on: the lease has no clauses
// from a classifier whose taxonomy has this feature, no term says either way, or the review hasn't run).
import { db } from './supabase.ts';
import { currentMonthlyRent, effectiveStatus, loadLeases, round2, termValue, today, type AnalyticsLease } from './analytics-core.ts';
import { hasRenewalOption, hasTerminationOption } from './analytics-risk.ts';
import type { LeaseStatus } from './types.ts';

export type FeatureGroup = 'economics' | 'options' | 'operations' | 'risk';

interface FeatureDef {
  id: string;
  group: FeatureGroup;
  /** Clause types in the standard taxonomy (lib/abstract.ts CLAUSE_TYPES). */
  standard: string[];
  /** Clause types in the SVM / LangChain / Llama taxonomy (lib/lease-clauses.ts names). */
  lease: string[];
  /** Abstract term that also answers the question: 'yes', 'no' (term says none), or null (term silent). */
  term?: (l: AnalyticsLease) => 'yes' | 'no' | null;
}

const NONE = /^(none|no|n\/a|na|not applicable|nil|-|—)\.?$/i;

/** 'yes' when the term has a meaningful value, 'no' when it says "none", null when it is empty. */
function termState(key: string, positiveNumber = false) {
  return (l: AnalyticsLease): 'yes' | 'no' | null => {
    const v = termValue(l, key);
    if (v === null || v === undefined) return null;
    if (positiveNumber) {
      const n = Number(v);
      return Number.isFinite(n) ? (n > 0 ? 'yes' : 'no') : null;
    }
    const s = String(v).trim();
    if (!s) return null;
    return NONE.test(s) ? 'no' : 'yes';
  };
}

const optionTerm = (key: string, has: (l: AnalyticsLease) => boolean) => (l: AnalyticsLease): 'yes' | 'no' | null => {
  if (termValue(l, key) === null) return null;
  return has(l) ? 'yes' : 'no';
};

/** Column order of the matrix. The CAM cap feature (id 'cam_cap') is computed separately from lease_insights. */
export const FEATURES: FeatureDef[] = [
  // Rent and economics
  { id: 'rent_escalation', group: 'economics', standard: ['Rent Escalation', 'CPI Adjustment'], lease: [], term: termState('rent_escalations') },
  { id: 'percentage_rent', group: 'economics', standard: ['Percentage Rent'], lease: ['Percentage Rent', 'Gross Sales/Receipts'] },
  { id: 'free_rent', group: 'economics', standard: ['Free Rent', 'Abatement'], lease: ['Free Rent/Abatement'] },
  { id: 'cam_cap', group: 'economics', standard: [], lease: [] },
  { id: 'gross_up', group: 'economics', standard: [], lease: ['Gross-up'] },
  { id: 'audit_rights', group: 'economics', standard: ['Audit Rights'], lease: ['Audits'] },
  { id: 'security_deposit', group: 'economics', standard: ['Security Deposit', 'Letter of Credit'], lease: ['Security Deposit'], term: termState('security_deposit', true) },
  { id: 'guaranty', group: 'economics', standard: ['Guaranty'], lease: ['Guaranty'], term: termState('guarantor') },
  // Options
  { id: 'renewal_option', group: 'options', standard: ['Renewal Option'], lease: ['Renewal'], term: optionTerm('renewal_options', hasRenewalOption) },
  { id: 'termination_option', group: 'options', standard: ['Termination Option', 'Early Termination'], lease: ['Termination Option', 'Early Termination', 'Kick Out'], term: optionTerm('termination_options', hasTerminationOption) },
  { id: 'expansion', group: 'options', standard: ['Expansion Option'], lease: ['Expansion Rights'] },
  { id: 'rofr', group: 'options', standard: ['ROFR'], lease: ['Right of First Refusal'] },
  { id: 'rofo', group: 'options', standard: ['ROFO'], lease: ['Right of First Offer'] },
  { id: 'purchase_option', group: 'options', standard: [], lease: ['Right to Purchase'] },
  { id: 'relocation', group: 'options', standard: ['Relocation'], lease: ['Right to Relocate'] },
  // Use and operations (mostly retail)
  { id: 'co_tenancy', group: 'operations', standard: ['Co-Tenancy'], lease: ['Co-Tenancy'] },
  { id: 'exclusive_use', group: 'operations', standard: ['Exclusive Use'], lease: ['Exclusive Rights'] },
  { id: 'radius_restriction', group: 'operations', standard: ['Radius Restriction'], lease: ['Radius Restriction'] },
  { id: 'go_dark', group: 'operations', standard: ['Go Dark'], lease: ['Go Dark'] },
  { id: 'continuous_operation', group: 'operations', standard: ['Continuous Operation'], lease: ['Store Operation'] },
  { id: 'signage', group: 'operations', standard: ['Signage'], lease: ['Signage'] },
  { id: 'parking', group: 'operations', standard: ['Parking'], lease: ['Parking Requirements'] },
  // Risk and legal
  { id: 'assignment', group: 'risk', standard: ['Assignment and Subletting', 'Change of Control'], lease: ['Assignment and Subleasing'] },
  { id: 'holdover', group: 'risk', standard: ['Holdover'], lease: ['HoldOver'] },
  { id: 'snda', group: 'risk', standard: ['Subordination', 'SNDA'], lease: ['Subordination'] },
  { id: 'estoppel', group: 'risk', standard: ['Estoppel'], lease: ['Estoppel'] },
  { id: 'hazardous_materials', group: 'risk', standard: ['Hazardous Materials'], lease: ['Environmental/Hazardous Materials'] },
  { id: 'casualty', group: 'risk', standard: ['Casualty'], lease: ['Damage/Destruction'] },
  { id: 'force_majeure', group: 'risk', standard: ['Force Majeure'], lease: [] },
  { id: 'limitation_of_liability', group: 'risk', standard: ['Limitation of Liability'], lease: [] },
];

/** Classifier sources whose clause types come from lease_clauses.json; the rest use CLAUSE_TYPES. */
const LEASE_TAXONOMY_SOURCES = new Set(['svm', 'langchain', 'llama']);

export type CellState = 'yes' | 'no' | 'unknown';
export interface Cell {
  state: CellState;
  via?: 'clause' | 'term' | 'insights';
  /** Matching clauses (via 'clause'). */
  count?: number;
  document_id?: string;
  page?: number | null;
  /** CAM cap feature: the cap from the lease review (percent per year). */
  cap?: { pct: number; cumulative: boolean | null; controllable_only: boolean | null };
}

export interface BenchmarkLease {
  id: string;
  tenant_name: string | null;
  premises_address: string | null;
  property_type: string | null;
  status: LeaseStatus;
  expiration_date: string | null;
  rentable_area: number | null;
  annual_rent: number | null;
  /** Taxonomies its clauses were classified with ('standard', 'lease'); empty = no clauses yet. */
  classified: ('standard' | 'lease')[];
  cells: Record<string, Cell>;
}

export interface BenchmarkResponse {
  features: { id: string; group: FeatureGroup; clause_types: string[] }[];
  leases: BenchmarkLease[];
}

interface SummaryEntry { lease_id: string; clause_type: string; source: string; n: number; document_id: string; page: number | null }
interface CamTerms { cap_pct?: unknown; cap_cumulative?: unknown; cap_controllable_only?: unknown }

function camCapCell(insights: { status: string; cam_terms: CamTerms | null } | undefined): Cell {
  if (!insights || insights.status !== 'completed' || !insights.cam_terms) return { state: 'unknown' };
  const pct = Number(insights.cam_terms.cap_pct);
  if (!Number.isFinite(pct) || pct <= 0) return { state: 'no', via: 'insights' };
  const bool = (v: unknown) => (typeof v === 'boolean' ? v : null);
  return {
    state: 'yes',
    via: 'insights',
    cap: { pct: round2(pct), cumulative: bool(insights.cam_terms.cap_cumulative), controllable_only: bool(insights.cam_terms.cap_controllable_only) },
  };
}

export async function clauseBenchmark(orgId: string): Promise<BenchmarkResponse> {
  const [leases, summaryRes, insightsRes] = await Promise.all([
    loadLeases(orgId),
    db().rpc('lease_clause_summary', { p_org: orgId }),
    db().from('lease_insights').select('lease_id, status, cam_terms').eq('org_id', orgId),
  ]);
  if (summaryRes.error) throw new Error(`Clause summary: ${summaryRes.error.message}`);
  if (insightsRes.error) throw new Error(insightsRes.error.message);

  const byLease = new Map<string, SummaryEntry[]>();
  for (const e of (summaryRes.data ?? []) as SummaryEntry[]) byLease.set(e.lease_id, [...(byLease.get(e.lease_id) ?? []), e]);
  const insights = new Map((insightsRes.data ?? []).map((r) => [r.lease_id as string, r as { status: string; cam_terms: CamTerms | null }]));
  const now = today();

  const rows: BenchmarkLease[] = leases.map((l) => {
    const entries = byLease.get(l.id) ?? [];
    const taxonomies = new Set<'standard' | 'lease'>();
    for (const e of entries) {
      if (e.source === 'user') continue;   // users can pick either taxonomy; that says nothing about coverage
      taxonomies.add(LEASE_TAXONOMY_SOURCES.has(e.source) ? 'lease' : 'standard');
    }
    const cells: Record<string, Cell> = {};
    for (const f of FEATURES) {
      if (f.id === 'cam_cap') { cells[f.id] = camCapCell(insights.get(l.id)); continue; }
      const types = new Set([...f.standard, ...f.lease]);
      const hits = entries.filter((e) => types.has(e.clause_type));
      if (hits.length) {
        const first = [...hits].sort((a, b) => (a.page ?? 1e9) - (b.page ?? 1e9))[0];
        cells[f.id] = { state: 'yes', via: 'clause', count: hits.reduce((n, e) => n + e.n, 0), document_id: first.document_id, page: first.page };
        continue;
      }
      const fromTerm = f.term?.(l) ?? null;
      if (fromTerm) { cells[f.id] = { state: fromTerm, via: 'term' }; continue; }
      // "No" only when a classifier that can recognise this feature has read the lease.
      const covered = (taxonomies.has('standard') && f.standard.length > 0) || (taxonomies.has('lease') && f.lease.length > 0);
      cells[f.id] = covered ? { state: 'no', via: 'clause' } : { state: 'unknown' };
    }
    const monthly = currentMonthlyRent(l, now);
    return {
      id: l.id,
      tenant_name: l.tenant_name,
      premises_address: l.premises_address,
      property_type: l.property_type,
      status: effectiveStatus(l, now),
      expiration_date: l.expiration_date,
      rentable_area: l.rentable_area,
      annual_rent: monthly !== null ? round2(monthly * 12) : null,
      classified: [...taxonomies],
      cells,
    };
  });

  // By tenant; leases without a tenant name last.
  rows.sort((a, b) => Number(!a.tenant_name) - Number(!b.tenant_name) || (a.tenant_name ?? '').localeCompare(b.tenant_name ?? ''));
  return {
    features: FEATURES.map((f) => ({ id: f.id, group: f.group, clause_types: [...new Set([...f.standard, ...f.lease])] })),
    leases: rows,
  };
}
