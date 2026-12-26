-- Opening stock and the weighment slip format (client, 26 Dec 2026).
--
--  * Opening stock per variety, entered once when the ERP starts: paddy in the yard / godown, or rice in
--    the store (and, if loose, in its rice tank). It is in Inventory at once; opening paddy is also offered
--    to the soaking tanks like unloaded paddy, and opening rice can be sold (oldest lot first).
--  * What the weighment slip prints is chosen on Weighbridge -> Slip format.

create sequence if not exists public.opening_stock_seq;
create table if not exists public.opening_stock (
  id uuid primary key default gen_random_uuid(),
  lot_no text not null unique default 'OPEN-' || nextval('public.opening_stock_seq'),
  plant_id uuid not null references public.plants (id),
  kind text not null check (kind in ('paddy', 'rice')),
  variety_id uuid not null references public.varieties (id),
  location_id uuid not null references public.locations (id),
  tank_id uuid references public.rice_tanks (id),
  qty_kg numeric(14, 2) not null check (qty_kg > 0),
  as_of date not null,
  note text,
  request_id uuid,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancelled_by uuid,
  cancel_reason text,
  check (tank_id is null or kind = 'rice')
);
create index if not exists opening_stock_request_idx on public.opening_stock (request_id);
alter table public.opening_stock enable row level security;
drop policy if exists opening_stock_read on public.opening_stock;
create policy opening_stock_read on public.opening_stock for select to authenticated using (public.has_role('admin', 'management', 'qc_head', 'production_manager'));
drop trigger if exists audit_opening_stock on public.opening_stock;
create trigger audit_opening_stock after insert or update on public.opening_stock for each row execute function public.audit_trigger();

alter table public.production_batches add column if not exists source_opening_id uuid references public.opening_stock (id);
create index if not exists production_batches_opening_idx on public.production_batches (source_opening_id) where source_opening_id is not null;

-- Opening paddy not yet taken into production.
create or replace function public.opening_left_kg(p_id uuid)
returns numeric language sql stable security definer set search_path = public as $$
  select o.qty_kg - coalesce((select sum(b.output_kg) from public.production_batches b where b.source_opening_id = o.id and b.status <> 'cancelled'), 0)
  from public.opening_stock o where o.id = p_id;
$$;

-- p_lines: [{"variety_id": "...", "qty_kg": 12000, "tank_id": null}, ...]. Returns the number of entries made.
create or replace function public.add_opening_stock(p_kind text, p_location uuid, p_lines jsonb, p_as_of date default null, p_note text default null, p_request uuid default null)
returns integer language plpgsql security definer set search_path = public as $$
declare
  r record;
  o public.opening_stock;
  t public.rice_tanks;
  v_loc public.locations;
  v_n integer := 0;
begin
  perform public.require_role('admin', 'management');
  if p_request is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_request::text, 0));
    select count(*) into v_n from public.opening_stock where request_id = p_request;
    if v_n > 0 then return v_n; end if;
  end if;
  if p_kind is null or p_kind not in ('paddy', 'rice') then raise exception 'Choose paddy or rice.'; end if;
  if coalesce(p_as_of, current_date) > (now() at time zone 'Asia/Kolkata')::date then raise exception 'The stock date cannot be in the future.'; end if;
  select * into v_loc from public.locations where id = p_location and active;
  if not found then raise exception 'Choose where the stock is.'; end if;
  if p_kind = 'paddy' and v_loc.kind not in ('yard', 'raw_store', 'other') then raise exception '% is not a paddy location.', v_loc.name; end if;
  if p_kind = 'rice' and v_loc.kind not in ('finished_store', 'other') then raise exception '% is not a rice store.', v_loc.name; end if;

  perform set_config('app.via_rpc', 'on', true);
  for r in select * from jsonb_to_recordset(p_lines) as x (variety_id uuid, qty_kg numeric, tank_id uuid) loop
    if coalesce(r.qty_kg, 0) <= 0 then raise exception 'Quantities must be more than zero.'; end if;
    if not exists (select 1 from public.varieties where id = r.variety_id) then raise exception 'Variety not found'; end if;
    insert into public.opening_stock (plant_id, kind, variety_id, location_id, tank_id, qty_kg, as_of, note, request_id)
    values (v_loc.plant_id, p_kind, r.variety_id, p_location, r.tank_id, r.qty_kg, coalesce(p_as_of, (now() at time zone 'Asia/Kolkata')::date), nullif(btrim(p_note), ''), p_request)
    returning * into o;
    insert into public.stock_movements (plant_id, movement_type, variety_id, location_id, lot_no, qty_kg, reference_type, reference_id, reference_no, note)
    values (o.plant_id, 'adjustment', o.variety_id, o.location_id, o.lot_no, o.qty_kg, 'opening_stock', o.id, o.lot_no, 'Opening stock (' || p_kind || ')');
    if r.tank_id is not null then
      select * into t from public.rice_tanks where id = r.tank_id and active for update;
      if not found then raise exception 'Rice tank not found'; end if;
      if t.variety_id is distinct from r.variety_id and public.rice_tank_balance_kg(t.id) >= 1 then
        raise exception 'TANK_VARIETY: % already holds %.', t.name, (select name from public.varieties where id = t.variety_id);
      end if;
      if t.capacity_kg is not null and public.rice_tank_balance_kg(t.id) + r.qty_kg > t.capacity_kg then
        raise exception 'TANK_FULL: % has room for % kg more.', t.name, t.capacity_kg - public.rice_tank_balance_kg(t.id);
      end if;
      perform public.rice_tank_switch(t.id, r.variety_id);
      insert into public.rice_tank_adjustments (tank_id, variety_id, kind, qty_kg, note) values (t.id, r.variety_id, 'opening', r.qty_kg, o.lot_no);
    end if;
    v_n := v_n + 1;
  end loop;
  perform set_config('app.via_rpc', 'off', true);
  if v_n = 0 then raise exception 'Enter the quantity of at least one variety.'; end if;
  return v_n;
end;
$$;

-- A wrong entry: only while none of it has been used.
create or replace function public.cancel_opening_stock(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare
  o public.opening_stock;
begin
  perform public.require_role('admin', 'management');
  if nullif(btrim(p_reason), '') is null then raise exception 'A reason is required.'; end if;
  select * into o from public.opening_stock where id = p_id and cancelled_at is null for update;
  if not found then raise exception 'Entry not found or already cancelled.'; end if;
  if (select coalesce(sum(qty_kg), 0) from public.stock_movements where lot_no = o.lot_no and variety_id = o.variety_id and location_id = o.location_id) < o.qty_kg then
    raise exception '% is already partly used, so it cannot be cancelled.', o.lot_no;
  end if;
  if o.tank_id is not null then
    perform 1 from public.rice_tanks where id = o.tank_id for update;
    if (select variety_id from public.rice_tanks where id = o.tank_id) is distinct from o.variety_id or public.rice_tank_balance_kg(o.tank_id) < o.qty_kg then
      raise exception 'This rice is already packed from the tank, so it cannot be cancelled.';
    end if;
    insert into public.rice_tank_adjustments (tank_id, variety_id, kind, qty_kg, note) values (o.tank_id, o.variety_id, 'opening_cancelled', -o.qty_kg, o.lot_no);
  end if;
  perform set_config('app.via_rpc', 'on', true);
  insert into public.stock_movements (plant_id, movement_type, variety_id, location_id, lot_no, qty_kg, reference_type, reference_id, reference_no, note)
  values (o.plant_id, 'reversal', o.variety_id, o.location_id, o.lot_no, -o.qty_kg, 'opening_stock', o.id, o.lot_no, 'Opening stock cancelled: ' || btrim(p_reason));
  perform set_config('app.via_rpc', 'off', true);
  update public.opening_stock set cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = btrim(p_reason) where id = p_id;
end;
$$;

-- Internal: take part of an opening paddy lot into production, as create_receipt_batch() does for a truck.
create or replace function public.create_opening_receipt(p_id uuid, p_qty_kg numeric)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  o public.opening_stock;
  v_id uuid;
  v_no text;
  v_at timestamptz;
begin
  perform public.require_stage_role('receipt');
  select * into o from public.opening_stock where id = p_id and kind = 'paddy' and cancelled_at is null for update;
  if not found then raise exception 'Opening stock not found'; end if;
  if p_qty_kg <= 0 or p_qty_kg > public.opening_left_kg(p_id) then raise exception '% has % kg left.', o.lot_no, public.opening_left_kg(p_id); end if;
  v_at := o.as_of::timestamp at time zone 'Asia/Kolkata';
  v_no := public.next_batch_no('receipt');
  perform set_config('app.via_rpc', 'on', true);
  insert into public.production_batches (batch_no, stage, plant_id, status, variety_id, input_kg, output_kg, output_qty_status, started_at, ended_at,
                                         source_opening_id, source_snapshot, stock_location_id, remarks)
  values (v_no, 'receipt', o.plant_id, 'completed', o.variety_id, p_qty_kg, p_qty_kg, 'approved', v_at, v_at, o.id,
          jsonb_build_object('opening', true, 'lot_no', o.lot_no, 'accepted_kg', p_qty_kg, 'variety', (select name from public.varieties where id = o.variety_id)),
          o.location_id, 'Opening stock ' || o.lot_no)
  returning id into v_id;
  insert into public.stock_movements (plant_id, movement_type, variety_id, location_id, lot_no, qty_kg, reference_type, reference_id, reference_no, note)
  values (o.plant_id, 'production_issue', o.variety_id, o.location_id, o.lot_no, -p_qty_kg, 'production_batch', v_id, v_no, 'Issued to production');
  perform public.prod_event(v_id, 'created', p_qty_kg);
  perform public.prod_ledger(v_id, 'input', p_qty_kg, 'approved');
  perform public.prod_ledger(v_id, 'output', p_qty_kg, 'approved');
  perform public.prod_ledger(v_id, 'stock_issue', -p_qty_kg, 'approved', null, 'Lot ' || o.lot_no);
  perform set_config('app.via_rpc', 'off', true);
  return v_id;
end;
$$;

create or replace function public.unloaded_paddy_summary()
returns table (variety_id uuid, variety text, std_tank_kg numeric, waiting_kg numeric, trucks bigint, oldest_at timestamptz)
language plpgsql stable security definer set search_path = public
as $$
begin
  if not public.can_view_production() then
    raise exception 'PERMISSION_DENIED: your role is not allowed to perform this action' using errcode = '42501';
  end if;
  return query
  with pool as (
    -- Trucks already received into production with paddy left (e.g. a part-filled tank).
    select b.variety_id, public.batch_available_kg(b.id) as kg, b.started_at as at, b.id::text as truck
    from public.production_batches b
    where b.stage = 'receipt' and b.status = 'completed'
    union all
    -- Posted unloading QC that has not entered production yet.
    select l.variety_id, l.accepted_kg, coalesce(q.posted_at, q.created_at), l.id::text
    from public.qc_inbound_lines l
    join public.qc_inbound q on q.id = l.qc_id and q.status = 'posted'
    where coalesce(l.accepted_kg, 0) > 0
      and not exists (select 1 from public.production_batches pb where pb.source_qc_line_id = l.id)
    union all
    -- Paddy entered as opening stock.
    select o.variety_id, public.opening_left_kg(o.id), o.as_of::timestamp at time zone 'Asia/Kolkata', o.id::text
    from public.opening_stock o where o.kind = 'paddy' and o.cancelled_at is null
  )
  select v.id, v.name, v.std_tank_kg, round(sum(p.kg), 2), count(*), min(p.at)
  from pool p join public.varieties v on v.id = p.variety_id
  where p.kg >= 1
  group by v.id, v.name, v.std_tank_kg
  order by min(p.at);
end;
$$;

create or replace function public.start_soaking_standard(
  p_tank uuid, p_variety uuid, p_started_at timestamptz default null, p_request uuid default null, p_remarks text default null)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  v public.varieties;
  v_id uuid;
  v_need numeric;
  v_take numeric;
  v_batch uuid;
  v_inputs jsonb := '[]'::jsonb;
  r record;
begin
  perform public.require_stage_role('soaking');
  if p_request is not null then
    select id into v_id from public.production_batches where request_id = p_request;
    if found then return v_id; end if;
  end if;
  select * into v from public.varieties where id = p_variety;
  if not found then raise exception 'Choose the paddy variety for this tank.'; end if;
  if v.std_tank_kg is null then
    raise exception 'NO_STANDARD_WEIGHT: set the standard paddy weight per tank for % in Admin → Masters → Varieties first.', v.name;
  end if;
  v_need := v.std_tank_kg;

  -- Oldest paddy first: trucks already in production with some left, then posted QC not yet received.
  for r in
    select * from (
      select 'b' as kind, b.id, public.batch_available_kg(b.id) as kg, b.started_at as at
      from public.production_batches b
      where b.stage = 'receipt' and b.status = 'completed' and b.variety_id = p_variety
      union all
      select 'q', l.id, l.accepted_kg, coalesce(q.posted_at, q.created_at)
      from public.qc_inbound_lines l
      join public.qc_inbound q on q.id = l.qc_id and q.status = 'posted'
      where l.variety_id = p_variety and coalesce(l.accepted_kg, 0) > 0
        and not exists (select 1 from public.production_batches pb where pb.source_qc_line_id = l.id)
      union all
      select 'o', o.id, public.opening_left_kg(o.id), o.as_of::timestamp at time zone 'Asia/Kolkata'
      from public.opening_stock o where o.kind = 'paddy' and o.cancelled_at is null and o.variety_id = p_variety
    ) x
    where x.kg >= 1
    order by x.at, x.kind
  loop
    exit when v_need < 1;
    v_take := least(r.kg, v_need);
    if r.kind = 'o' then
      -- Only what this tank needs leaves the opening stock.
      v_batch := public.create_opening_receipt(r.id, v_take);
    elsif r.kind = 'q' then
      v_batch := public.create_receipt_batch(r.id, null, null);
    else
      v_batch := r.id;
    end if;
    v_inputs := v_inputs || jsonb_build_array(jsonb_build_object('batch_id', v_batch, 'qty_kg', v_take));
    v_need := v_need - v_take;
  end loop;

  if jsonb_array_length(v_inputs) = 0 then
    raise exception 'NOTHING_UNLOADED: no unloaded % paddy is waiting. Post the unloading QC first.', v.name;
  end if;
  return public.start_production_batch('soaking', p_tank, v_inputs, p_started_at, p_request,
    coalesce(nullif(btrim(p_remarks), ''),
      case when v_need >= 1 then 'Part tank: only ' || round(v.std_tank_kg - v_need) || ' kg of ' || v.name || ' was waiting' end),
    null);
end;
$$;

-- ---------------------------------------------------------------------------
-- Weighment slip format
-- ---------------------------------------------------------------------------
create table if not exists public.weighment_slip_format (
  id boolean primary key default true check (id),
  -- {"party": true, "charges": false, ...}; a part not named here prints as it always has.
  parts jsonb not null default '{}',
  updated_by uuid,
  updated_at timestamptz not null default now()
);
insert into public.weighment_slip_format (id) values (true) on conflict do nothing;
alter table public.weighment_slip_format enable row level security;
drop policy if exists weighment_slip_format_read on public.weighment_slip_format;
create policy weighment_slip_format_read on public.weighment_slip_format for select to authenticated using (public.is_active_user());

create or replace function public.save_weighment_slip_format(p_parts jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.require_role('admin', 'management', 'weighbridge_operator');
  if jsonb_typeof(p_parts) <> 'object' or exists (select 1 from jsonb_each(p_parts) where jsonb_typeof(value) <> 'boolean') then raise exception 'Invalid slip format'; end if;
  update public.weighment_slip_format set parts = p_parts, updated_by = auth.uid(), updated_at = now() where id;
end;
$$;

-- Order number and variety for the slip (the operator cannot read the orders themselves).
create or replace function public.weighment_slip_order(p_ticket uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public.require_role('admin', 'management', 'weighbridge_operator', 'qc_head', 'commercial');
  return (
    select jsonb_build_object('order_no', coalesce(po.po_no, so.so_no), 'variety', v.name, 'broker', b.name)
    from public.weighbridge_tickets t
    left join public.po_lines pl on pl.id = t.po_line_id left join public.purchase_orders po on po.id = pl.po_id
    left join public.so_lines sl on sl.id = t.so_line_id left join public.sales_orders so on so.id = sl.so_id
    left join public.varieties v on v.id = coalesce(pl.variety_id, sl.variety_id)
    left join public.brokers b on b.id = coalesce(t.broker_id, po.broker_id, so.broker_id)
    where t.id = p_ticket);
end;
$$;

do $$
declare f text;
begin
  foreach f in array array['opening_left_kg(uuid)', 'add_opening_stock(text, uuid, jsonb, date, text, uuid)', 'cancel_opening_stock(uuid, text)',
    'save_weighment_slip_format(jsonb)', 'weighment_slip_order(uuid)'] loop
    execute 'revoke execute on function public.' || f || ' from public, anon';
    execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
end $$;
revoke execute on function public.create_opening_receipt(uuid, numeric) from public, anon, authenticated;
