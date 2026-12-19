-- Apply to live: 2026-12-20. Migration 20261220000047 (store room).
begin;
-- Store room (client, 20 Dec 2026): replaces the "Rice Mill Stock Room" Google Sheet.
--
-- Items: item name, item number, store number, box number, quantity in hand.
-- Entries (the log): every item going in or out, how many, and who took it / brought it.
-- The quantity is only changed by entries, so the log always adds up to the stock.
-- Admin, management and the store custodian use it.

create or replace function public.can_use_store()
returns boolean language sql stable security definer set search_path = public as $$
  select public.has_role('admin', 'management', 'store_custodian');
$$;
revoke execute on function public.can_use_store() from public, anon;
grant execute on function public.can_use_store() to authenticated;

create table if not exists public.store_items (
  id uuid primary key default gen_random_uuid(),
  item_name text not null check (btrim(item_name) <> ''),
  item_no text not null check (btrim(item_no) <> ''),
  store_no text,
  box_no text,
  qty numeric(12, 2) not null default 0 check (qty >= 0),
  min_qty numeric(12, 2) check (min_qty is null or min_qty >= 0),
  active boolean not null default true,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- One row per item in one place (the same item number can be a steam valve and a ball valve).
create unique index if not exists store_items_unique on public.store_items
  (upper(btrim(item_name)), upper(btrim(item_no)), upper(coalesce(btrim(store_no), '')), upper(coalesce(btrim(box_no), '')));

create sequence if not exists public.store_entry_seq start 1;
create table if not exists public.store_entries (
  id uuid primary key default gen_random_uuid(),
  entry_no text not null unique default ('ST-' || lpad(nextval('public.store_entry_seq')::text, 5, '0')),
  item_id uuid not null references public.store_items (id),
  direction text not null check (direction in ('in', 'out', 'opening')),
  qty numeric(12, 2) not null check (qty > 0 or (direction = 'opening' and qty >= 0)),
  balance_after numeric(12, 2) not null,
  taken_by text,
  note text,
  entered_by uuid default auth.uid(),
  entered_at timestamptz not null default now()
);
create index if not exists store_entries_item_idx on public.store_entries (item_id, entered_at desc);
create index if not exists store_entries_at_idx on public.store_entries (entered_at desc);

alter table public.store_items enable row level security;
alter table public.store_entries enable row level security;
drop policy if exists store_items_read on public.store_items;
create policy store_items_read on public.store_items for select to authenticated using (public.can_use_store());
drop policy if exists store_entries_read on public.store_entries;
create policy store_entries_read on public.store_entries for select to authenticated using (public.can_use_store());
grant select on public.store_items, public.store_entries to authenticated;

drop trigger if exists audit_store_items on public.store_items;
create trigger audit_store_items after insert or update or delete on public.store_items
  for each row execute function public.audit_trigger();

-- Add an item (with the quantity already in the store) or change its name / number / place.
-- p: {id?, item_name, item_no, store_no, box_no, min_qty, qty (new items only), active}
create or replace function public.store_save_item(p jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_qty numeric;
  v_min numeric;
begin
  if not public.can_use_store() then
    raise exception 'PERMISSION_DENIED: only admin, management or the store custodian can change the store room' using errcode = '42501';
  end if;
  if nullif(btrim(p ->> 'item_name'), '') is null or nullif(btrim(p ->> 'item_no'), '') is null then
    raise exception 'Item name and item number are required';
  end if;
  begin
    v_qty := coalesce(nullif(p ->> 'qty', '')::numeric, 0);
    v_min := nullif(p ->> 'min_qty', '')::numeric;
  exception when others then
    raise exception 'Quantity must be a number';
  end;
  if v_qty < 0 or coalesce(v_min, 0) < 0 then raise exception 'Quantity cannot be negative'; end if;

  begin
    if v_id is null then
      insert into public.store_items (item_name, item_no, store_no, box_no, min_qty, qty)
      values (upper(btrim(p ->> 'item_name')), upper(btrim(p ->> 'item_no')), nullif(upper(btrim(p ->> 'store_no')), ''),
              nullif(upper(btrim(p ->> 'box_no')), ''), v_min, v_qty)
      returning id into v_id;
      insert into public.store_entries (item_id, direction, qty, balance_after, note)
      values (v_id, 'opening', v_qty, v_qty, 'Opening stock');
    else
      update public.store_items set
        item_name = upper(btrim(p ->> 'item_name')),
        item_no = upper(btrim(p ->> 'item_no')),
        store_no = nullif(upper(btrim(p ->> 'store_no')), ''),
        box_no = nullif(upper(btrim(p ->> 'box_no')), ''),
        min_qty = v_min,
        active = coalesce((p ->> 'active')::boolean, active),
        updated_at = now()
      where id = v_id;
      if not found then raise exception 'Item not found'; end if;
    end if;
  exception when unique_violation then
    raise exception 'This item (same name, number, store and box) is already in the list';
  end;
  return v_id;
end;
$$;
revoke execute on function public.store_save_item(jsonb) from public, anon;
grant execute on function public.store_save_item(jsonb) to authenticated;

-- Item in or out of the store room. Out cannot take more than is there.
create or replace function public.store_entry(p_item uuid, p_direction text, p_qty numeric, p_taken_by text, p_note text default null)
returns text language plpgsql security definer set search_path = public as $$
declare
  it public.store_items;
  v_bal numeric;
  v_no text;
begin
  if not public.can_use_store() then
    raise exception 'PERMISSION_DENIED: only admin, management or the store custodian can record store entries' using errcode = '42501';
  end if;
  if p_direction not in ('in', 'out') then raise exception 'Choose In or Out'; end if;
  if p_qty is null or p_qty <= 0 then raise exception 'Quantity must be more than 0'; end if;
  if p_direction = 'out' and nullif(btrim(p_taken_by), '') is null then
    raise exception 'Write who is taking the item';
  end if;
  select * into it from public.store_items where id = p_item for update;
  if not found then raise exception 'Item not found'; end if;
  if p_direction = 'out' and p_qty > it.qty then
    raise exception 'Only % of % % (%) in the store; cannot take %', it.qty, it.item_name, it.item_no, coalesce('store ' || it.store_no, 'no store'), p_qty;
  end if;
  v_bal := it.qty + case when p_direction = 'in' then p_qty else -p_qty end;
  update public.store_items set qty = v_bal, updated_at = now() where id = p_item;
  insert into public.store_entries (item_id, direction, qty, balance_after, taken_by, note)
  values (p_item, p_direction, p_qty, v_bal, nullif(btrim(p_taken_by), ''), nullif(btrim(p_note), ''))
  returning entry_no into v_no;
  return v_no;
end;
$$;
revoke execute on function public.store_entry(uuid, text, numeric, text, text) from public, anon;
grant execute on function public.store_entry(uuid, text, numeric, text, text) to authenticated;

-- Bring the Google Sheet in: rows of {item_no, store_no, box_no, qty, item_name}. New items are
-- added with their quantity as opening stock; items already in the list are left alone.
create or replace function public.store_import(p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r jsonb;
  v_added integer := 0;
  v_skipped integer := 0;
  v_bad integer := 0;
begin
  if not public.can_use_store() then
    raise exception 'PERMISSION_DENIED: only admin, management or the store custodian can import items' using errcode = '42501';
  end if;
  if jsonb_typeof(p_rows) <> 'array' then raise exception 'Nothing to import'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    if nullif(btrim(r ->> 'item_name'), '') is null or nullif(btrim(r ->> 'item_no'), '') is null then
      v_bad := v_bad + 1;
      continue;
    end if;
    if exists (select 1 from public.store_items i
                where upper(btrim(i.item_name)) = upper(btrim(r ->> 'item_name')) and upper(btrim(i.item_no)) = upper(btrim(r ->> 'item_no'))
                  and upper(coalesce(btrim(i.store_no), '')) = upper(coalesce(btrim(r ->> 'store_no'), ''))
                  and upper(coalesce(btrim(i.box_no), '')) = upper(coalesce(btrim(r ->> 'box_no'), ''))) then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    begin
      perform public.store_save_item(r - 'id');
      v_added := v_added + 1;
    exception when others then
      v_bad := v_bad + 1;
    end;
  end loop;
  return jsonb_build_object('added', v_added, 'already_there', v_skipped, 'not_read', v_bad);
end;
$$;
revoke execute on function public.store_import(jsonb) from public, anon;
grant execute on function public.store_import(jsonb) to authenticated;
commit;
