-- abstract_field_reviews is an audit trail (migration 0620): rows can't be changed or deleted directly.
-- Deletes cascading from a deleted document or organization are allowed (pg_trigger_depth() > 1: the foreign key's
-- own trigger is running), so deleting a lease file still works; the access log keeps the record of that deletion.
create or replace function public.abstract_field_reviews_append_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception 'abstract_field_reviews is append-only';
end $$;

drop trigger if exists abstract_field_reviews_no_change on public.abstract_field_reviews;
create trigger abstract_field_reviews_no_change before update or delete on public.abstract_field_reviews
  for each row execute function public.abstract_field_reviews_append_only();
