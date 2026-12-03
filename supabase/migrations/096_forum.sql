-- 096_forum.sql
--
-- A public Q&A forum for the marketplace. Anyone with an account can ask
-- (searchers and businesses alike); replying ("responding") is the monetised
-- surface: searchers and admins may reply freely, but a merchant/venue may only
-- reply while they hold a paid (non-standard) subscription. Starter businesses
-- can read the forum but not respond.
--
-- Writes do NOT go through PostgREST: the `forum` edge function inserts with the
-- service role after running AI moderation and the reply-entitlement check, so
-- neither moderation nor the starter-supplier gate can be bypassed from the
-- browser. Public SELECT is published rows only (authors and admins see more).

-- ── Tables ────────────────────────────────────────────────────────────────
create table if not exists public.forum_threads (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles(id) on delete cascade,
  author_name text not null default '',
  author_role text not null default 'searcher',
  title       text not null,
  body        text not null,
  status      text not null default 'pending'
              check (status in ('pending','published','rejected')),
  moderation  jsonb not null default '{}'::jsonb,
  reply_count integer not null default 0,
  pinned      boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists forum_threads_status_idx
  on public.forum_threads (status, updated_at desc);

create table if not exists public.forum_replies (
  id          uuid primary key default gen_random_uuid(),
  thread_id   uuid not null references public.forum_threads(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  author_name text not null default '',
  author_role text not null default 'searcher',
  body        text not null,
  status      text not null default 'pending'
              check (status in ('pending','published','rejected')),
  moderation  jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists forum_replies_thread_idx
  on public.forum_replies (thread_id, status, created_at);

-- ── Row-level security ────────────────────────────────────────────────────
alter table public.forum_threads enable row level security;
alter table public.forum_replies enable row level security;

create policy "forum threads visible when published"
  on public.forum_threads for select using (status = 'published');
create policy "forum thread author sees own"
  on public.forum_threads for select using (auth.uid() = user_id);
create policy "forum thread admin sees all"
  on public.forum_threads for select using (public.is_admin());

create policy "forum replies visible when published"
  on public.forum_replies for select using (status = 'published');
create policy "forum reply author sees own"
  on public.forum_replies for select using (auth.uid() = user_id);
create policy "forum reply admin sees all"
  on public.forum_replies for select using (public.is_admin());

-- No INSERT/UPDATE/DELETE policies: for anon/authenticated the absence of a
-- policy denies the statement, so the only write path is the service-role edge
-- function. That is deliberate — it is the moderation/entitlement boundary.

-- ── reply_count / last-activity maintenance ───────────────────────────────
create or replace function public.forum_touch_thread()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and new.status = 'published' then
    update public.forum_threads
       set reply_count = reply_count + 1, updated_at = now()
     where id = new.thread_id;
  elsif tg_op = 'UPDATE' then
    if new.status = 'published' and old.status is distinct from 'published' then
      update public.forum_threads
         set reply_count = reply_count + 1, updated_at = now()
       where id = new.thread_id;
    elsif new.status is distinct from 'published' and old.status = 'published' then
      update public.forum_threads
         set reply_count = greatest(reply_count - 1, 0), updated_at = now()
       where id = new.thread_id;
    end if;
  elsif tg_op = 'DELETE' and old.status = 'published' then
    update public.forum_threads
       set reply_count = greatest(reply_count - 1, 0), updated_at = now()
     where id = old.thread_id;
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists forum_reply_count_trg on public.forum_replies;
create trigger forum_reply_count_trg
  after insert or update or delete on public.forum_replies
  for each row execute function public.forum_touch_thread();

-- ── Reply entitlement ─────────────────────────────────────────────────────
-- Searchers and admins may respond. Merchants/venues may respond only while
-- they hold a paid tier. This is also what the UI calls to render the reply
-- box vs. the upgrade prompt.
create or replace function public.forum_can_respond()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is not null and exists (
    select 1
      from public.profiles p
      left join lateral (
        select s.directory_tier
          from public.subscriptions s
         where s.user_id = p.id
           and s.status in ('active','trialing','past_due')
         order by s.created_at desc
         limit 1
      ) sub on true
     where p.id = auth.uid()
       and (
             p.role in ('searcher','admin')
          or (p.role in ('merchant','venue')
              and coalesce(sub.directory_tier, 'standard') <> 'standard')
       )
  );
$$;
grant execute on function public.forum_can_respond() to anon, authenticated;

-- ── Admin moderation ──────────────────────────────────────────────────────
create or replace function public.forum_moderate(
  p_kind text, p_id uuid, p_decision text, p_note text default ''
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  if p_decision not in ('approve','reject') then
    raise exception 'decision must be approve or reject';
  end if;

  if p_kind = 'thread' then
    update public.forum_threads
       set status = case when p_decision = 'approve' then 'published' else 'rejected' end,
           moderation = moderation || jsonb_build_object('reviewed_at', now(), 'review_note', p_note)
     where id = p_id;
    if not found then raise exception 'thread not found'; end if;
  elsif p_kind = 'reply' then
    update public.forum_replies
       set status = case when p_decision = 'approve' then 'published' else 'rejected' end,
           moderation = moderation || jsonb_build_object('reviewed_at', now(), 'review_note', p_note)
     where id = p_id;
    if not found then raise exception 'reply not found'; end if;
  else
    raise exception 'kind must be thread or reply';
  end if;
end;
$$;
grant execute on function public.forum_moderate(text, uuid, text, text) to authenticated;
