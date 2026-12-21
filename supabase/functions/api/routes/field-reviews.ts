// /api/field-reviews — sign-off of AI-extracted abstract fields (lib/field-reviews.ts, migration 0620).
//   GET  /queue?include_unscored=1&lease_id=  → fields that need review across the organization (or one lease)
//   GET  /leases/:leaseId                     → every extracted field of a lease with its review state, plus history
//   POST /sign-off { items: [{ document_id, field, action: 'verified' | 'unverified', note? }] }  (editor)
//   PUT  /threshold { threshold }             → the organization's confidence threshold (org admin)
// Corrections go through PATCH /api/leases/:id/documents/:docId/abstract (with an optional note), which records a
// 'corrected' row here.
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types.ts';
import { requireRole, withOrg } from '../lib/auth.ts';
import { ApiError, badRequest, num, readJson, str } from '../lib/http.ts';
import { db, must } from '../lib/supabase.ts';
import { logAccess } from '../lib/access-log.ts';
import {
  EXTRACTED_FIELD_KEYS, fieldConfidence, isSignedOff, latestReviews, orgThreshold, recordReview, reviewReason,
  selectAllDocuments, userNames, type ReviewReason,
} from '../lib/field-reviews.ts';

const router = new Hono<AppEnv>();
router.use('*', withOrg);

const UUID_RE = /^[0-9a-f-]{36}$/i;
const REASON_ORDER: Record<ReviewReason, number> = { low_confidence: 0, no_source: 1, unscored: 2 };

router.get('/queue', async (c) => {
  const orgId = c.get('orgId');
  const leaseId = str(c.req.query('lease_id'));
  if (leaseId && !UUID_RE.test(leaseId)) throw badRequest('Invalid lease id');
  const includeUnscored = c.req.query('include_unscored') === '1';
  const [threshold, docs, reviews] = await Promise.all([orgThreshold(orgId), selectAllDocuments(orgId, leaseId ?? undefined), latestReviews(orgId, leaseId ?? undefined)]);
  const leaseIds = [...new Set(docs.map((d) => d.lease_id))];
  const leases = new Map<string, { tenant_name: string | null; premises_address: string | null }>();
  for (let i = 0; i < leaseIds.length; i += 200) {
    const rows = must(await db().from('leases').select('id, tenant_name, premises_address').eq('org_id', orgId).in('id', leaseIds.slice(i, i + 200)), 'leases') as
      { id: string; tenant_name: string | null; premises_address: string | null }[];
    for (const r of rows) leases.set(r.id, r);
  }

  let totalFields = 0;
  let signedOff = 0;
  const items = [];
  for (const d of docs) {
    if (d.doc_type === 'other') continue;
    for (const key of EXTRACTED_FIELD_KEYS) {
      const value = d.abstract?.[key];
      if (value === null || value === undefined || value === '') continue;
      totalFields++;
      if (isSignedOff(reviews.get(`${d.id}|${key}`), value)) { signedOff++; continue; }
      const reason = reviewReason(d.abstract, key, threshold);
      if (!reason || (reason === 'unscored' && !includeUnscored)) continue;
      const lease = leases.get(d.lease_id);
      items.push({
        document_id: d.id,
        lease_id: d.lease_id,
        tenant_name: lease?.tenant_name ?? null,
        premises_address: lease?.premises_address ?? null,
        document_title: d.title,
        doc_type: d.doc_type,
        field: key,
        value,
        page: d.abstract?.pages?.[key] ?? null,
        quote: d.abstract?.quotes?.[key] ?? null,
        confidence: fieldConfidence(d.abstract, key),
        reason,
        reopened: reviews.has(`${d.id}|${key}`),   // signed off before, but the value changed or it was withdrawn
      });
    }
  }
  items.sort((a, b) =>
    REASON_ORDER[a.reason] - REASON_ORDER[b.reason]
    || (a.confidence ?? 1) - (b.confidence ?? 1)
    || (a.tenant_name ?? '').localeCompare(b.tenant_name ?? '')
    || EXTRACTED_FIELD_KEYS.indexOf(a.field) - EXTRACTED_FIELD_KEYS.indexOf(b.field));
  return c.json({ threshold, total_fields: totalFields, signed_off: signedOff, items });
});

router.get('/leases/:leaseId', async (c) => {
  const orgId = c.get('orgId');
  const leaseId = c.req.param('leaseId');
  if (!UUID_RE.test(leaseId)) throw new ApiError('not_found', 'Lease not found');
  const lease = must(await db().from('leases').select('id').eq('id', leaseId).eq('org_id', orgId).maybeSingle(), 'lease');
  if (!lease) throw new ApiError('not_found', 'Lease not found');
  const [threshold, docs, reviews] = await Promise.all([orgThreshold(orgId), selectAllDocuments(orgId, leaseId), latestReviews(orgId, leaseId)]);
  const docIds = docs.map((d) => d.id);

  const history = docIds.length
    ? must(await db().from('abstract_field_reviews')
      .select('id, document_id, field, action, value, previous_value, ai_confidence, note, reviewed_by, reviewed_at')
      .eq('org_id', orgId).in('document_id', docIds).order('reviewed_at', { ascending: false }).limit(1000), 'history') as
      { id: number; document_id: string; field: string; action: string; value: unknown; previous_value: unknown; ai_confidence: number | null; note: string | null; reviewed_by: string | null; reviewed_at: string }[]
    : [];
  const names = await userNames([...history.map((h) => h.reviewed_by), ...[...reviews.values()].map((r) => r.reviewed_by)]);

  const fields = [];
  for (const d of docs) {
    for (const key of EXTRACTED_FIELD_KEYS) {
      const value = d.abstract?.[key];
      const latest = reviews.get(`${d.id}|${key}`);
      if ((value === null || value === undefined || value === '') && !latest) continue;
      const signed = isSignedOff(latest, value);
      const reason = reviewReason(d.abstract, key, threshold);
      fields.push({
        document_id: d.id,
        field: key,
        value: value ?? null,
        page: d.abstract?.pages?.[key] ?? null,
        quote: d.abstract?.quotes?.[key] ?? null,
        confidence: fieldConfidence(d.abstract, key),
        reason,
        needs_review: !signed && reason !== null && reason !== 'unscored',
        signed_off: signed,
        latest: latest ? { action: latest.action, value: latest.value, note: latest.note, by: latest.reviewed_by ? names.get(latest.reviewed_by) ?? null : null, at: latest.reviewed_at } : null,
      });
    }
  }
  return c.json({
    threshold,
    fields,
    history: history.map((h) => ({ ...h, ai_confidence: h.ai_confidence === null ? null : Number(h.ai_confidence), by: h.reviewed_by ? names.get(h.reviewed_by) ?? null : null })),
  });
});

router.post('/sign-off', requireRole('editor'), async (c) => {
  const orgId = c.get('orgId');
  const userId = c.get('user').id;
  const body = await readJson(c);
  const raw = Array.isArray(body.items) ? body.items : [];
  if (!raw.length) throw badRequest('Send at least one field');
  if (raw.length > 200) throw badRequest('At most 200 fields at a time');
  const items = raw.map((it: Record<string, unknown>) => ({
    documentId: str(it?.document_id) ?? '',
    field: str(it?.field) ?? '',
    action: it?.action === 'unverified' ? 'unverified' as const : 'verified' as const,
    note: str(it?.note),
  }));
  for (const it of items) {
    if (!UUID_RE.test(it.documentId)) throw badRequest('Invalid document id');
    if (!EXTRACTED_FIELD_KEYS.includes(it.field)) throw badRequest(`Unknown field "${it.field}"`);
  }
  const docIds = [...new Set(items.map((i: { documentId: string }) => i.documentId))];
  const docs = must(await db().from('documents').select('id, lease_id, abstract').eq('org_id', orgId).in('id', docIds), 'documents') as
    { id: string; lease_id: string | null; abstract: Record<string, unknown> & { confidence?: Record<string, number> } | null }[];
  const byId = new Map(docs.map((d) => [d.id, d]));
  if (byId.size !== docIds.length) throw new ApiError('not_found', 'Document not found');

  for (const it of items) {
    const doc = byId.get(it.documentId)!;
    const value = doc.abstract?.[it.field] ?? null;
    if (it.action === 'verified' && (value === null || value === '')) throw badRequest('Only fields with a value can be confirmed; enter the value instead.');
    await recordReview({
      orgId, documentId: doc.id, leaseId: doc.lease_id, field: it.field, action: it.action,
      value, aiConfidence: fieldConfidence(doc.abstract, it.field), note: it.note, userId,
    });
  }
  const leases = [...new Set(docs.map((d) => d.lease_id).filter(Boolean))] as string[];
  for (const leaseId of leases) {
    const mine = items.filter((i: { documentId: string }) => byId.get(i.documentId)?.lease_id === leaseId);
    await logAccess({ orgId, userId, action: 'edit', leaseId, details: { field_reviews: mine.map((i: { documentId: string; field: string; action: string }) => ({ document_id: i.documentId, field: i.field, action: i.action })) } });
  }
  return c.json({ recorded: items.length });
});

router.put('/threshold', requireRole('admin'), async (c) => {
  const t = num((await readJson(c)).threshold);
  if (t === null || t < 0 || t > 1) throw badRequest('The threshold is a number from 0 to 1');
  must(await db().from('organizations').update({ review_threshold: Math.round(t * 100) / 100 }).eq('id', c.get('orgId')), 'save threshold');
  return c.json({ threshold: Math.round(t * 100) / 100 });
});

export default router;
