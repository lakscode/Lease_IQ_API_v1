// Field review: editors confirm or correct the abstract fields the AI extracted, with an append-only audit trail
// (abstract_field_reviews, migration 0620). The AI gives a confidence (0..1) and a supporting quote per field
// (documents.abstract.confidence / .quotes). A field needs review when it is not signed off and
//   low_confidence  its confidence is below the organization's review_threshold
//   no_source       it has no confidence (older extraction) and no source page
//   unscored        it has no confidence but has a source page (listed only on request)
// A field is signed off while its latest review row is 'verified' or 'corrected' and that row's value equals the
// field's current value; editing the value or a re-analysis that changes it reopens the field.
import { ABSTRACT_FIELDS } from './abstract.ts';
import { db, must } from './supabase.ts';

export type ReviewReason = 'low_confidence' | 'no_source' | 'unscored';
export type ReviewAction = 'verified' | 'corrected' | 'unverified';

export const EXTRACTED_FIELD_KEYS = ABSTRACT_FIELDS.filter((f) => f.key !== 'changes_made').map((f) => f.key);

export interface LatestReview {
  document_id: string;
  field: string;
  action: ReviewAction;
  value: unknown;
  note: string | null;
  reviewed_by: string | null;
  reviewed_at: string;
}

type Abstract = Record<string, unknown> & {
  pages?: Record<string, number>;
  confidence?: Record<string, number>;
  quotes?: Record<string, string>;
};

const isSet = (v: unknown) => v !== null && v !== undefined && v !== '';
/** Values are compared as stored (coerced per field kind), so 1200 and "1200" differ only if the kind changed. */
export const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function fieldConfidence(abstract: Abstract | null | undefined, key: string): number | null {
  const c = abstract?.confidence?.[key];
  return typeof c === 'number' && Number.isFinite(c) ? c : null;
}

/** Why a field would need review (ignoring sign-off), or null if it is confident enough. */
export function reviewReason(abstract: Abstract | null | undefined, key: string, threshold: number): ReviewReason | null {
  if (!isSet(abstract?.[key])) return null;
  const conf = fieldConfidence(abstract, key);
  if (conf !== null) return conf < threshold ? 'low_confidence' : null;
  return abstract?.pages?.[key] ? 'unscored' : 'no_source';
}

export function isSignedOff(review: LatestReview | undefined, currentValue: unknown): boolean {
  return Boolean(review && review.action !== 'unverified' && sameValue(review.value, currentValue));
}

export async function orgThreshold(orgId: string): Promise<number> {
  const { data } = await db().from('organizations').select('review_threshold').eq('id', orgId).maybeSingle();
  const n = Number((data as { review_threshold?: unknown } | null)?.review_threshold);
  return Number.isFinite(n) ? n : 0.8;
}

/** Latest review per document|field for an organization, or for one lease. */
export async function latestReviews(orgId: string, leaseId?: string): Promise<Map<string, LatestReview>> {
  const { data, error } = await db().rpc('latest_field_reviews', { p_org: orgId, p_lease: leaseId ?? null });
  if (error) throw new Error(`Field reviews: ${error.message}`);
  return new Map(((data ?? []) as LatestReview[]).map((r) => [`${r.document_id}|${r.field}`, r]));
}

export async function userNames(ids: (string | null)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((v): v is string => Boolean(v)))];
  if (!unique.length) return new Map();
  const rows = must(await db().from('profiles').select('id, email, display_name').in('id', unique), 'profiles') as { id: string; email: string | null; display_name: string | null }[];
  return new Map(rows.map((r) => [r.id, r.display_name || r.email || r.id]));
}

/** Record one review row. Corrections are recorded by the abstract edit route (PATCH .../abstract). */
export async function recordReview(row: {
  orgId: string; documentId: string; leaseId: string | null; field: string; action: ReviewAction;
  value: unknown; previousValue?: unknown; aiConfidence: number | null; note?: string | null; userId: string;
}): Promise<void> {
  must(await db().from('abstract_field_reviews').insert({
    org_id: row.orgId,
    document_id: row.documentId,
    lease_id: row.leaseId,
    field: row.field,
    action: row.action,
    value: row.value ?? null,
    previous_value: row.action === 'corrected' ? (row.previousValue ?? null) : null,
    ai_confidence: row.aiConfidence,
    note: row.note?.trim() ? row.note.trim().slice(0, 2000) : null,
    reviewed_by: row.userId,
  }), 'record field review');
}

/** An organization's lease documents (or one lease's), past PostgREST's 1,000-row page size. */
export async function selectAllDocuments(orgId: string, leaseId?: string) {
  const out: DocRow[] = [];
  for (let from = 0; ; from += 1000) {
    let q = db().from('documents').select('id, lease_id, title, doc_type, abstract, effective_date, created_at')
      .eq('org_id', orgId).not('lease_id', 'is', null).order('id').range(from, from + 999);
    if (leaseId) q = q.eq('lease_id', leaseId);
    const rows = must(await q, 'documents') as DocRow[];
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

export interface DocRow {
  id: string; lease_id: string; title: string | null; doc_type: string; abstract: Abstract | null;
  effective_date: string | null; created_at: string;
}
