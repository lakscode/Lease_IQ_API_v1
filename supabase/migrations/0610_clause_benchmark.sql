-- Clause benchmark (GET /api/portfolio/clauses, lib/clause-benchmark.ts): which clause types each lease of an
-- organization has. One summary entry per lease, clause type and classifier source, with the clause count and the
-- first clause (document and page) for links. Returned as one jsonb array so PostgREST's row limit doesn't cut
-- large portfolios short. Removed (dismissed) clauses are left out.

create index if not exists clauses_org_lease_idx on public.clauses (org_id, lease_id);

create or replace function public.lease_clause_summary(p_org uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'lease_id', s.lease_id, 'clause_type', s.clause_type, 'source', s.source, 'n', s.n,
           'document_id', s.document_id, 'page', s.page)), '[]'::jsonb)
  from (
    select distinct on (c.lease_id, c.clause_type, c.source)
           c.lease_id, c.clause_type, c.source,
           count(*) over (partition by c.lease_id, c.clause_type, c.source)::int as n,
           c.document_id, c.page
    from public.clauses c
    where c.org_id = p_org and c.lease_id is not null and not c.dismissed
    order by c.lease_id, c.clause_type, c.source, c.page nulls last
  ) s
$$;

revoke all on function public.lease_clause_summary(uuid) from public, anon, authenticated;
grant execute on function public.lease_clause_summary(uuid) to service_role;
