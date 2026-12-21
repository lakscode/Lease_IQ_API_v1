-- Field sign-off (lib/field-reviews.ts, routes/field-reviews.ts): an editor confirms or corrects each abstract field
-- the AI extracted. Append-only: every sign-off, correction and withdrawal is a new row, so the table is the audit
-- trail. A field counts as signed off while its latest row is 'verified' or 'corrected' AND that row's value still
-- equals the field's current value (a later edit or re-analysis that changes the value reopens it).
-- The AI's confidence and supporting quote per field live in documents.abstract.confidence / .quotes (new extractions).

create table if not exists public.abstract_field_reviews (
  id             bigserial primary key,
  org_id         uuid not null references public.organizations (id) on delete cascade,
  document_id    uuid not null references public.documents (id) on delete cascade,
  lease_id       uuid,
  field          text not null,
  action         text not null check (action in ('verified', 'corrected', 'unverified')),
  value          jsonb,          -- the field's value this row signs off (after the correction, for 'corrected')
  previous_value jsonb,          -- 'corrected': the value before the correction
  ai_confidence  numeric,        -- the AI's confidence for the field at the time (null for older extractions)
  note           text,
  reviewed_by    uuid references auth.users (id) on delete set null,
  reviewed_at    timestamptz not null default now()
);
create index if not exists abstract_field_reviews_doc_idx on public.abstract_field_reviews (document_id, field, reviewed_at desc);
create index if not exists abstract_field_reviews_org_idx on public.abstract_field_reviews (org_id, reviewed_at desc);
create index if not exists abstract_field_reviews_lease_idx on public.abstract_field_reviews (lease_id, reviewed_at desc);

alter table public.abstract_field_reviews enable row level security;
drop policy if exists "org read" on public.abstract_field_reviews;
create policy "org read" on public.abstract_field_reviews for select using (public.can_read_org(org_id));
-- Written only by the API (service role), never changed or deleted: it is an audit trail.
revoke insert, update, delete on public.abstract_field_reviews from anon, authenticated;

-- Fields whose AI confidence is below this go to the review queue (org admins can change it).
alter table public.organizations add column if not exists review_threshold numeric not null default 0.8
  check (review_threshold >= 0 and review_threshold <= 1);

-- Latest review row per document and field of an organization (optionally one lease), as one jsonb array so
-- PostgREST's row limit doesn't apply. Used to decide which fields are signed off.
create or replace function public.latest_field_reviews(p_org uuid, p_lease uuid default null)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'document_id', r.document_id, 'field', r.field, 'action', r.action, 'value', r.value,
           'note', r.note, 'reviewed_by', r.reviewed_by, 'reviewed_at', r.reviewed_at)), '[]'::jsonb)
  from (
    select distinct on (document_id, field) *
    from public.abstract_field_reviews
    -- By the document's current lease (a document can be moved to another lease after it was reviewed).
    where org_id = p_org
      and (p_lease is null or document_id in (select d.id from public.documents d where d.lease_id = p_lease and d.org_id = p_org))
    order by document_id, field, reviewed_at desc, id desc
  ) r
$$;

revoke all on function public.latest_field_reviews(uuid, uuid) from public, anon, authenticated;
grant execute on function public.latest_field_reviews(uuid, uuid) to service_role;
