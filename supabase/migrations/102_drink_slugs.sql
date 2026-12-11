-- 102_drink_slugs.sql — give every bottle a stable, human URL
--
-- Product pages were /product?name=<exact bottle name>. That is one HTML file
-- answering for 125 bottles, so Google sees a single page with query strings and
-- nothing worth ranking. A slug lets each bottle have its own static URL
-- (/bottles/<slug>) that can be prerendered, canonicalised and sit in the
-- sitemap.
--
-- ds_slugify is deliberately plain: lowercase, transliterate the Latin-1 accents
-- that actually appear in the catalogue, collapse everything else to hyphens.

create or replace function public.ds_slugify(input text)
returns text
language sql
immutable
as $fn$
  select coalesce(
    nullif(
      trim(both '-' from regexp_replace(
        translate(lower(coalesce(input, '')),
                  'àáâãäåāăąèéêëēėęěìíîïīįòóôõöøōőùúûüūůűñçčšžýÿ’''',
                  'aaaaaaaaaeeeeeeeeiiiiiioooooooouuuuuuunccszyy--'),
        '[^a-z0-9]+', '-', 'g'
      )),
      ''
    ),
    'item'
  );
$fn$;

comment on function public.ds_slugify(text) is
  'URL slug for a catalogue row. Latin-1 accents transliterated, everything else collapsed to hyphens.';

alter table public.drinks add column if not exists slug text;

-- Backfill, appending -2, -3 ... where two bottles share a slug.
with base as (
  select id,
         public.ds_slugify(name) as s,
         row_number() over (partition by public.ds_slugify(name) order by created_at, id) as rn
    from public.drinks
)
update public.drinks d
   set slug = case when b.rn = 1 then b.s else b.s || '-' || b.rn end
  from base b
 where d.id = b.id
   and (d.slug is null or d.slug = '');

alter table public.drinks alter column slug set not null;
create unique index if not exists drinks_slug_key on public.drinks (slug);

comment on column public.drinks.slug is
  'Stable public URL segment: /bottles/<slug>. Set automatically from name.';

-- New bottles (manual add or supplier import) get a slug without the client
-- having to send one.
create or replace function public.drinks_set_slug()
returns trigger
language plpgsql
as $fn$
declare
  base text;
  candidate text;
  n integer := 1;
begin
  if new.slug is null or new.slug = '' then
    base := public.ds_slugify(new.name);
    candidate := base;
    while exists (select 1 from public.drinks where slug = candidate and id <> new.id) loop
      n := n + 1;
      candidate := base || '-' || n;
    end loop;
    new.slug := candidate;
  end if;
  return new;
end;
$fn$;

drop trigger if exists drinks_default_slug on public.drinks;
create trigger drinks_default_slug
  before insert or update of name on public.drinks
  for each row execute function public.drinks_set_slug();

do $$
declare
  missing integer;
  example text;
begin
  select count(*) into missing from public.drinks where slug is null or slug = '';
  select slug into example from public.drinks order by created_at limit 1;
  raise notice '102: % bottle(s) without a slug. Example: %', missing, example;
end $$;
