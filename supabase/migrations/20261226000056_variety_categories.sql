-- Paddy and rice varieties apart (client, 26 Dec 2026).
--
--  * category: paddy or rice. Empty = not sorted yet, shown under both.
--  * variety_type: the type of rice (Hybrid, Sambha...); its lengths (6.7, 6.8...) are the varieties under it.
-- Orders then ask paddy / rice, the type of rice, and only then the variety.

alter table public.varieties
  add column if not exists category text check (category in ('paddy', 'rice')),
  add column if not exists variety_type text;
comment on column public.varieties.category is 'paddy or rice; empty = not sorted yet, offered under both';
comment on column public.varieties.variety_type is 'Type of rice this variety (length) belongs to, e.g. Hybrid';

-- Sort only what the name says clearly; the rest is sorted in Admin -> Masters.
update public.varieties set category = 'paddy' where category is null and name ~* '\mpaddy\M' and code !~* '^L[0-9]{3}$';
update public.varieties
   set category = 'rice', variety_type = coalesce(variety_type, nullif(btrim(regexp_replace(name, '\s*[0-9]+(\.[0-9]+)?\s*MM\s*$', '', 'i')), ''))
 where category is null and name ~* '[0-9]\s*MM\s*$';
