-- API rate limiting (lib/rate-limit.ts). Fixed-window counters shared by every API instance (each Edge Function
-- invocation can land on a different isolate, so in-memory counters would not work).
-- One call to rate_limit_hit() per request counts it against all of its limits and returns the ones it exceeds.
-- Unlogged: counters are throwaway, so skip the WAL; a crash only resets them.

create unlogged table if not exists public.rate_limit_counters (
  bucket        text not null,          -- e.g. 'user:<uuid>:ai:3600' or 'ip:1.2.3.4:public:60'
  window_start  timestamptz not null,
  n             integer not null,
  primary key (bucket, window_start)
);
create index if not exists rate_limit_counters_window_idx on public.rate_limit_counters (window_start);

alter table public.rate_limit_counters enable row level security;
revoke all on public.rate_limit_counters from anon, authenticated;

-- Count one hit against each (bucket, window seconds, max hits) and return the limits now exceeded,
-- with the seconds until that window resets. No rows back = allowed.
create or replace function public.rate_limit_hit(p_buckets text[], p_windows integer[], p_limits integer[])
returns table (limit_bucket text, hits integer, max_hits integer, retry_after integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  i      integer;
  ws     timestamptz;
  cnt    integer;
begin
  for i in 1 .. coalesce(array_length(p_buckets, 1), 0) loop
    ws := to_timestamp(floor(extract(epoch from now()) / p_windows[i]) * p_windows[i]);
    insert into public.rate_limit_counters as r (bucket, window_start, n)
    values (p_buckets[i], ws, 1)
    on conflict (bucket, window_start) do update set n = r.n + 1
    returning r.n into cnt;
    if cnt > p_limits[i] then
      limit_bucket := p_buckets[i];
      hits := cnt;
      max_hits := p_limits[i];
      retry_after := greatest(1, ceil(extract(epoch from (ws + make_interval(secs => p_windows[i]) - now())))::integer);
      return next;
    end if;
  end loop;
  -- Now and then, drop windows that ended long ago (the longest window is one day).
  if random() < 0.01 then
    delete from public.rate_limit_counters where window_start < now() - interval '2 days';
  end if;
end;
$$;

revoke all on function public.rate_limit_hit(text[], integer[], integer[]) from public, anon, authenticated;
grant execute on function public.rate_limit_hit(text[], integer[], integer[]) to service_role;
