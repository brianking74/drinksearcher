-- 097_forum_categories.sql
--
-- The forum now presents as a board: category tabs across the top and a dense
-- thread table with a "last activity" column. Both need data the first cut did
-- not store:
--   category       which tab a thread belongs to (whisky/wine/champagne/sake/beer/general)
--   last_reply_by  who replied last, so the list can name them without a second
--                  round-trip per row (the reply trigger keeps it current)

alter table public.forum_threads
  add column if not exists category      text not null default 'general',
  add column if not exists last_reply_by text not null default '';

create index if not exists forum_threads_category_idx
  on public.forum_threads (category, updated_at desc);

-- Recreate the reply trigger so it also stamps the last responder.
create or replace function public.forum_touch_thread()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and new.status = 'published' then
    update public.forum_threads
       set reply_count = reply_count + 1,
           last_reply_by = new.author_name,
           updated_at = now()
     where id = new.thread_id;
  elsif tg_op = 'UPDATE' then
    if new.status = 'published' and old.status is distinct from 'published' then
      update public.forum_threads
         set reply_count = reply_count + 1,
             last_reply_by = new.author_name,
             updated_at = now()
       where id = new.thread_id;
    elsif new.status is distinct from 'published' and old.status = 'published' then
      update public.forum_threads
         set reply_count = greatest(reply_count - 1, 0),
             updated_at = now()
       where id = new.thread_id;
    end if;
  elsif tg_op = 'DELETE' and old.status = 'published' then
    update public.forum_threads
       set reply_count = greatest(reply_count - 1, 0),
           updated_at = now()
     where id = old.thread_id;
  end if;
  return coalesce(new, old);
end;
$$;
