-- 099_supplier_listing_approval.sql — a supplier listing is not public until approved
--
-- Until now the only SELECT policy on suppliers was `true`, so the moment a
-- supplier row existed — including one created by a self-service signup saving
-- their profile — it was visible in the public directory. Nothing reviewed it.
--
-- New model: every listing carries a status.
--   pending    created by the business itself; visible to them and to admins
--   published  live in the directory
--   rejected   hidden, kept for the record
--
-- Existing rows stay published. Admin-approved provisioning publishes directly:
-- a BEFORE INSERT trigger marks a row pending only when the signed-in user is
-- inserting their own listing (auth.uid() = user_id), which is exactly the
-- self-service path.

alter table public.suppliers
  add column if not exists status text not null default 'published';

alter table public.suppliers
  drop constraint if exists suppliers_status_check;
alter table public.suppliers
  add constraint suppliers_status_check check (status in ('pending','published','rejected'));

create index if not exists suppliers_status_idx on public.suppliers (status);

-- Self-service inserts start pending; everything else (provisioning, seeds,
-- admin-created rows) publishes immediately.
create or replace function public.suppliers_default_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if NEW.status is null or NEW.status = 'published' then
    begin
      if auth.uid() is not null and auth.uid() = NEW.user_id then
        NEW.status := 'pending';
      end if;
    exception when others then
      -- No JWT context (service role, cron): treat as trusted.
      null;
    end;
  end if;
  return NEW;
end;
$$;

drop trigger if exists suppliers_default_status on public.suppliers;
create trigger suppliers_default_status
  before insert on public.suppliers
  for each row execute function public.suppliers_default_status();

-- Public reads see published listings only. Owners see their own; admins see all.
drop policy if exists "Suppliers are viewable by everyone" on public.suppliers;
create policy "Suppliers are viewable by everyone" on public.suppliers
  for select
  using (
    status = 'published'
    or user_id = auth.uid()
    or public.is_admin()
  );
