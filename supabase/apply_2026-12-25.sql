-- Migrations 20261225000051 (accountant approves the sauda) and 20261225000052 (tanks per variety, packing, recovery).
-- Run once in the Supabase SQL Editor.
begin;

-- ==== 20261225000051_sauda_approval.sql
-- Accountant approves the sauda assigned after weighing (client, 25 Dec 2026).
--
--  * PO / SO picked on the weighing screen itself: the truck goes straight on, as before.
--  * Not known at the weighbridge: the truck is weighed without one and waits in Assign sauda.
--    Once the PO or SO is assigned there, an accountant approves it, and only then does the
--    truck reach QC. The accountant can also send it back with a reason.
--  * Weighing itself (first and second weight) never waits for this.
--
-- Setting sauda_needs_approval (1 = on, the default; 0 = no approval step).

insert into public.calc_settings (key, value, description) values
  ('sauda_needs_approval', 1, 'Assign sauda: 1 = a PO / SO assigned after weighing waits for the accountant before QC; 0 = no approval step')
on conflict (key) do nothing;

alter table public.weighbridge_tickets
  add column if not exists sauda_approved_at timestamptz,
  add column if not exists sauda_approved_by uuid references public.profiles (id),
  add column if not exists sauda_return_note text;
comment on column public.weighbridge_tickets.sauda_approved_at is
  'When the PO / SO was cleared: picked at weighing (sauda_approved_by empty) or approved by the accountant.';

-- Trucks that already have their sauda, or are already past the start of QC, carry on as they were.
select set_config('app.via_rpc', 'on', true), set_config('app.reason', 'Sauda approval introduced: earlier trucks carry on', true);
update public.weighbridge_tickets set sauda_approved_at = now()
 where sauda_approved_at is null and (po_line_id is not null or so_line_id is not null or status in ('qc_in_progress', 'submitted', 'posted'));
select set_config('app.via_rpc', 'off', true);

create or replace function public.sauda_cleared(p_approved_at timestamptz)
returns boolean language sql stable security definer set search_path = public as $$
  select p_approved_at is not null or public.calc_setting('sauda_needs_approval', 1) = 0;
$$;

-- Changing the PO / SO takes the approval off. Once approved, only an administrator or management may change it.
create or replace function public.ticket_sauda_approval_reset()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.po_line_id is not distinct from old.po_line_id and new.so_line_id is not distinct from old.so_line_id
     and new.po_line_ids is not distinct from old.po_line_ids then
    return new;
  end if;
  -- After posting, accounts may move the truck to another PO; that has its own check.
  if old.status = 'posted' or public.calc_setting('sauda_needs_approval', 1) = 0 then return new; end if;
  if old.sauda_approved_at is not null and (old.po_line_id is not null or old.so_line_id is not null)
     and auth.uid() is not null and not public.has_role('admin', 'management') then
    raise exception 'The sauda of RST % is already approved. Ask the accountant to send it back, then change it.', old.rst using errcode = 'P0001';
  end if;
  -- QC already running: an administrator's change stands without a second approval.
  if old.status <> 'awaiting_qc' and old.sauda_approved_at is not null then return new; end if;
  new.sauda_approved_at := null;
  new.sauda_approved_by := null;
  if new.po_line_id is not null or new.so_line_id is not null then new.sauda_return_note := null; end if;
  return new;
end;
$$;
drop trigger if exists ticket_sauda_approval_reset on public.weighbridge_tickets;
-- Runs after ticket_po_lines_sync (alphabetical order).
create trigger ticket_sauda_approval_reset before update on public.weighbridge_tickets
  for each row execute function public.ticket_sauda_approval_reset();

-- PO / SO picked on the weighing screen, by the operator who has just saved the ticket: no approval needed.
create or replace function public.set_sauda_at_weighing(p_ticket uuid, p_kind text, p_line uuid, p_party uuid default null, p_broker uuid default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  perform public.require_role('weighbridge_operator', 'admin', 'management');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.created_by is distinct from auth.uid() or t.created_at < now() - interval '15 minutes'
     or t.po_line_id is not null or t.so_line_id is not null or t.sauda_return_note is not null then
    raise exception 'The weighing of RST % is already saved. Use Assign sauda.', t.rst;
  end if;
  if p_kind = 'so' then
    perform public.set_ticket_sale(p_ticket, p_line);
  else
    perform public.set_ticket_saudas(p_ticket, p_party, p_broker, array[p_line]);
  end if;
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Sauda picked at weighing', true);
  update public.weighbridge_tickets set sauda_approved_at = now(), sauda_approved_by = null where id = p_ticket;
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- p_line is the sauda the accountant saw, so a change made meanwhile is never approved unseen.
create or replace function public.approve_ticket_sauda(p_ticket uuid, p_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  perform public.require_role('accountant', 'admin', 'management');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status in ('posted', 'cancelled', 'duplicate', 'exception') then raise exception 'RST % is %; there is nothing to approve.', t.rst, t.status; end if;
  if coalesce(t.po_line_id, t.so_line_id) is null then raise exception 'RST % has no PO or SO yet. Assign it first.', t.rst; end if;
  if coalesce(t.po_line_id, t.so_line_id) is distinct from p_line then
    raise exception 'The sauda of RST % was changed meanwhile. Check it again.', t.rst;
  end if;
  if t.sauda_approved_at is not null then return; end if;
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Sauda approved', true);
  update public.weighbridge_tickets set sauda_approved_at = now(), sauda_approved_by = auth.uid(), sauda_return_note = null where id = p_ticket;
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- Send back: the PO / SO comes off and the truck waits in Assign sauda again, with the reason.
create or replace function public.return_ticket_sauda(p_ticket uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  perform public.require_role('accountant', 'admin', 'management');
  if nullif(btrim(p_reason), '') is null then raise exception 'Write why the sauda is sent back.'; end if;
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status <> 'awaiting_qc' then raise exception 'QC has already started on RST %; the sauda cannot be sent back.', t.rst; end if;
  if coalesce(t.po_line_id, t.so_line_id) is null then raise exception 'RST % has no PO or SO to send back.', t.rst; end if;
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Sauda sent back: ' || btrim(p_reason), true);
  -- The approval comes off first, so the reset trigger lets the sauda go.
  update public.weighbridge_tickets set sauda_approved_at = null, sauda_approved_by = null where id = p_ticket;
  update public.weighbridge_tickets set po_line_id = null, po_line_ids = null, so_line_id = null, sauda_return_note = btrim(p_reason) where id = p_ticket;
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- The accountant's list. Accounts cannot read weighbridge tickets, so this returns only what the approval needs.
create or replace function public.sauda_approvals(p_done boolean default false)
returns table (ticket_id uuid, rst integer, vehicle_no text, vehicle_type text, direction text, gross_kg numeric, tare_kg numeric, net_kg numeric,
               weighed_at timestamptz, line_id uuid, order_no text, more_orders integer, party text, broker text, variety text,
               rate_per_qtl numeric, remaining_kg numeric, approved_at timestamptz, approved_by text)
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.require_role('accountant', 'admin', 'management');
  return query
  select t.id, t.rst, t.vehicle_no, t.vehicle_type, t.direction::text, t.gross_kg, t.tare_kg, t.net_kg, t.weighed_at,
         coalesce(t.po_line_id, t.so_line_id), coalesce(po.po_no, so.so_no), greatest(coalesce(cardinality(t.po_line_ids), 1) - 1, 0),
         pa.name, br.name, v.name, coalesce(pl.rate_per_qtl, sl.rate_per_qtl),
         case when pl.id is not null then (select b.remaining_kg from public.po_line_balances b where b.po_line_id = pl.id)
              else sl.ordered_kg - coalesce((select sum(ol.qty_kg) from public.qc_outbound_lines ol join public.qc_outbound q on q.id = ol.qc_id
                                             where ol.so_line_id = sl.id and q.status = 'posted'), 0) end,
         t.sauda_approved_at, pr.full_name
  from public.weighbridge_tickets t
  left join public.po_lines pl on pl.id = t.po_line_id
  left join public.purchase_orders po on po.id = pl.po_id
  left join public.so_lines sl on sl.id = t.so_line_id
  left join public.sales_orders so on so.id = sl.so_id
  left join public.varieties v on v.id = coalesce(pl.variety_id, sl.variety_id)
  left join public.parties pa on pa.id = t.party_id
  left join public.brokers br on br.id = t.broker_id
  left join public.profiles pr on pr.id = t.sauda_approved_by
  where coalesce(t.po_line_id, t.so_line_id) is not null
    and t.status not in ('cancelled', 'duplicate', 'exception')
    and case when p_done then t.sauda_approved_by is not null and t.sauda_approved_at > now() - interval '7 days'
             else t.sauda_approved_at is null and t.status <> 'posted' and public.calc_setting('sauda_needs_approval', 1) <> 0 end
  order by case when p_done then t.sauda_approved_at end desc, t.weighed_at
  limit 200;
end;
$$;

-- ---------------------------------------------------------------------------
-- QC waits for it
-- ---------------------------------------------------------------------------
create or replace function public.qc_inbound_needs_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  if new.amends_id is not null then return new; end if;
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if t.direction <> 'inbound' then return new; end if;
  if t.po_line_id is null then
    if public.calc_setting('qc_needs_sauda', 1) = 0 then return new; end if;
    raise exception 'RST % has no sauda yet. The weighbridge assigns the sauda first (Weighbridge -> Assign sauda); then QC can start.', t.rst
      using errcode = 'P0001';
  end if;
  if not public.sauda_cleared(t.sauda_approved_at) then
    raise exception 'The sauda of RST % is waiting for the accountant''s approval; then QC can start.', t.rst using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create or replace function public.qc_outbound_needs_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  if new.amends_id is not null then return new; end if;
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if public.sauda_cleared(t.sauda_approved_at) then return new; end if;
  if t.so_line_id is null then
    raise exception 'RST % has no sales order yet. Assign it first (Weighbridge -> Assign sauda); then QC can start.', t.rst using errcode = 'P0001';
  end if;
  raise exception 'The sales order of RST % is waiting for the accountant''s approval; then QC can start.', t.rst using errcode = 'P0001';
end;
$$;
drop trigger if exists qc_outbound_needs_sauda on public.qc_outbound;
create trigger qc_outbound_needs_sauda before insert on public.qc_outbound
  for each row execute function public.qc_outbound_needs_sauda();

create or replace function public.purchase_qc_search(p_query text)
returns table (ticket_id uuid, rst integer, vehicle_no text, vehicle_type text, gross_kg numeric, tare_kg numeric, net_kg numeric,
               weighed_at timestamptz, ticket_status text, qc_id uuid, qc_status text, po_no text, party text)
language sql stable security definer set search_path = public as $$
  with q as (select upper(regexp_replace(coalesce(p_query, ''), '\s', '', 'g')) as k)
  select t.id, t.rst, t.vehicle_no, t.vehicle_type, t.gross_kg, t.tare_kg, t.net_kg, t.weighed_at, t.status::text,
         qi.id, qi.status::text,
         coalesce(
           (select po.po_no from public.po_lines pl join public.purchase_orders po on po.id = pl.po_id where pl.id = t.po_line_id),
           (select po.po_no from public.qc_inbound_lines l join public.po_lines pl on pl.id = l.po_line_id
            join public.purchase_orders po on po.id = pl.po_id where l.qc_id = qi.id order by l.line_no limit 1)),
         coalesce(
           (select p.name from public.parties p where p.id = t.party_id),
           (select p.name from public.parties p where p.id = qi.supplier_id))
  from public.weighbridge_tickets t
  cross join q
  left join public.qc_inbound qi on qi.ticket_id = t.id and qi.status in ('draft', 'submitted', 'posted')
  where public.has_role('admin', 'qc_unloading', 'qc_head')
    and t.direction = 'inbound'
    and t.status in ('awaiting_qc', 'qc_in_progress', 'submitted', 'posted')
    and t.weighed_at > now() - interval '45 days'
    and ((t.po_line_id is not null and public.sauda_cleared(t.sauda_approved_at)) or qi.id is not null or public.calc_setting('qc_needs_sauda', 1) = 0)
    and (q.k = ''
         or t.rst::text = q.k
         or t.vehicle_key like '%' || q.k || '%'
         or (t.status in ('awaiting_qc', 'qc_in_progress')
             and exists (select 1 from public.purchase_orders po where po.status = 'open' and (upper(po.po_no) = q.k or upper(po.po_no) = 'PO-' || q.k))))
  order by (t.status in ('awaiting_qc', 'qc_in_progress')) desc, t.weighed_at desc
  limit 30;
$$;

create or replace function public.sales_qc_search(p_query text)
returns table (ticket_id uuid, rst integer, vehicle_no text, vehicle_type text, gross_kg numeric, tare_kg numeric, net_kg numeric,
               weighed_at timestamptz, ticket_status text, qc_id uuid, qc_status text, so_no text, party text)
language sql stable security definer set search_path = public as $$
  with q as (select upper(regexp_replace(coalesce(p_query, ''), '\s', '', 'g')) as k)
  select t.id, t.rst, t.vehicle_no, t.vehicle_type, t.gross_kg, t.tare_kg, t.net_kg, t.weighed_at, t.status::text,
         qo.id, qo.status::text,
         coalesce(
           (select so.so_no from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
            join public.sales_orders so on so.id = sl.so_id where l.qc_id = qo.id order by l.line_no limit 1),
           (select so.so_no from public.so_lines sl join public.sales_orders so on so.id = sl.so_id where sl.id = t.so_line_id)),
         coalesce(
           (select p.name from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
            join public.sales_orders so on so.id = sl.so_id join public.parties p on p.id = so.customer_id
            where l.qc_id = qo.id order by l.line_no limit 1),
           (select p.name from public.parties p where p.id = t.party_id))
  from public.weighbridge_tickets t
  cross join q
  left join public.qc_outbound qo on qo.ticket_id = t.id and qo.status in ('draft', 'submitted', 'posted')
  where public.has_role('admin', 'qc_loading', 'qc_head')
    and t.direction = 'outbound'
    and t.status in ('awaiting_qc', 'qc_in_progress', 'submitted', 'posted')
    and t.weighed_at > now() - interval '45 days'
    and (qo.id is not null or public.sauda_cleared(t.sauda_approved_at))
    and (q.k = ''
         or t.rst::text = q.k
         or t.vehicle_key like '%' || q.k || '%'
         or (t.status in ('awaiting_qc', 'qc_in_progress')
             and exists (select 1 from public.sales_orders so where so.status = 'open' and (upper(so.so_no) = q.k or upper(so.so_no) = 'SO-' || q.k))))
  order by (t.status in ('awaiting_qc', 'qc_in_progress')) desc, t.weighed_at desc
  limit 30;
$$;

revoke execute on function public.purchase_qc_search(text) from public, anon;
revoke execute on function public.sales_qc_search(text) from public, anon;
revoke execute on function public.sauda_cleared(timestamptz) from public, anon;
revoke execute on function public.set_sauda_at_weighing(uuid, text, uuid, uuid, uuid) from public, anon;
revoke execute on function public.approve_ticket_sauda(uuid, uuid) from public, anon;
revoke execute on function public.return_ticket_sauda(uuid, text) from public, anon;
revoke execute on function public.sauda_approvals(boolean) from public, anon;
grant execute on function public.purchase_qc_search(text) to authenticated;
grant execute on function public.sales_qc_search(text) to authenticated;
grant execute on function public.sauda_cleared(timestamptz) to authenticated;
grant execute on function public.set_sauda_at_weighing(uuid, text, uuid, uuid, uuid) to authenticated;
grant execute on function public.approve_ticket_sauda(uuid, uuid) to authenticated;
grant execute on function public.return_ticket_sauda(uuid, text) to authenticated;
grant execute on function public.sauda_approvals(boolean) to authenticated;


-- ==== 20261225000052_variety_tanks_packing.sql
-- Several paddy varieties at once, each in its own tanks, packed from its own rice tank
-- (client, 25 Dec 2026).
--
--  * Each variety carries its rice length (680, 640...) and its rice %; both are set on
--    Production -> Recovery standards by the administrator or production manager.
--  * A soaking tank can be assigned to a variety; it then takes only that variety. Different
--    varieties are not filled into one dryer (setting keep_varieties_apart, 1 = on).
--  * Rice tanks: each is assigned to a variety (and, if wanted, one grade). Milled output is put
--    into a tank of its own variety, and packing (bags x bag weight) is taken from the tank.
--  * Recovery per variety: paddy milled against rice made and rice packed, beside its standard %.
--
-- Packing is a production record. Finished stock is still received on Outputs ("To stock").

insert into public.calc_settings (key, value, description) values
  ('keep_varieties_apart', 1, 'Production: 1 = one dryer load holds one paddy variety; 0 = varieties may be mixed in a dryer')
on conflict (key) do nothing;

alter table public.varieties add column if not exists rice_length text;
comment on column public.varieties.rice_length is 'Rice length of this variety, e.g. 680 or 640.';

create or replace function public.set_variety_recovery(p_variety uuid, p_length text, p_rice_pct numeric)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.require_role('admin', 'production_manager');
  if p_rice_pct is not null and (p_rice_pct <= 0 or p_rice_pct > 100) then raise exception 'Rice %% must be between 0 and 100.'; end if;
  update public.varieties set rice_length = nullif(btrim(p_length), ''), est_yield_pct = coalesce(p_rice_pct, est_yield_pct) where id = p_variety;
  if not found then raise exception 'Variety not found'; end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Soaking tanks assigned to a variety; varieties kept apart in the dryers
-- ---------------------------------------------------------------------------
alter table public.production_equipment add column if not exists variety_id uuid references public.varieties (id);
comment on column public.production_equipment.variety_id is 'Soaking tank assigned to this variety; empty = any variety.';

create or replace function public.assign_tank_variety(p_tank uuid, p_variety uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  e public.production_equipment;
begin
  perform public.require_role('admin', 'production_manager');
  select * into e from public.production_equipment where id = p_tank for update;
  if not found or e.kind <> 'soaking_tank' then raise exception 'Soaking tank not found'; end if;
  update public.production_equipment set variety_id = p_variety where id = p_tank;
end;
$$;

create or replace function public.production_variety_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  e public.production_equipment;
  v_other text;
begin
  if tg_op = 'INSERT' and new.stage = 'soaking' then
    select * into e from public.production_equipment where id = new.equipment_id;
    if e.variety_id is not null and e.variety_id is distinct from new.variety_id then
      raise exception 'TANK_VARIETY: % is assigned to %. Choose that variety, or change the tank''s variety first.',
        e.name, (select name from public.varieties where id = e.variety_id);
    end if;
  elsif tg_op = 'UPDATE' and new.stage = 'steaming' and new.target_dryer_id is not null
        and new.target_dryer_id is distinct from old.target_dryer_id and public.calc_setting('keep_varieties_apart', 1) <> 0 then
    select coalesce(v.name, 'mixed') into v_other
    from public.production_batches l left join public.varieties v on v.id = l.variety_id
    where l.stage = 'steaming' and l.status = 'completed' and l.target_dryer_id = new.target_dryer_id and l.id <> new.id
      and l.variety_id is distinct from new.variety_id and public.batch_available_kg(l.id) >= 1
    limit 1;
    if v_other is not null then
      raise exception 'DRYER_VARIETY: % is filling with %. Choose another dryer so the varieties stay apart.',
        (select name from public.production_equipment where id = new.target_dryer_id), v_other;
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists production_variety_guard on public.production_batches;
create trigger production_variety_guard before insert or update on public.production_batches
  for each row execute function public.production_variety_guard();

-- ---------------------------------------------------------------------------
-- Rice tanks, filling and packing
-- ---------------------------------------------------------------------------
create table if not exists public.rice_tanks (
  id uuid primary key default gen_random_uuid(),
  plant_id uuid not null references public.plants (id),
  name text not null,
  capacity_kg numeric(14, 2) check (capacity_kg > 0),
  variety_id uuid not null references public.varieties (id),
  -- Empty = any rice grade of the variety (by-products need a tank of their own).
  grade_id uuid references public.rice_grades (id),
  active boolean not null default true,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  unique (plant_id, name)
);

create table if not exists public.rice_tank_fills (
  id uuid primary key default gen_random_uuid(),
  tank_id uuid not null references public.rice_tanks (id),
  output_id uuid not null references public.production_batches (id) on delete cascade,
  variety_id uuid not null references public.varieties (id),
  qty_kg numeric(14, 2) not null check (qty_kg > 0),
  request_id uuid unique,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancelled_by uuid,
  cancel_reason text
);
create index if not exists rice_tank_fills_tank_idx on public.rice_tank_fills (tank_id);
create index if not exists rice_tank_fills_output_idx on public.rice_tank_fills (output_id);

create sequence if not exists public.rice_packing_seq;
create table if not exists public.rice_packings (
  id uuid primary key default gen_random_uuid(),
  packing_no text not null unique default 'PACK-' || nextval('public.rice_packing_seq'),
  tank_id uuid not null references public.rice_tanks (id),
  -- Kept as they were on the day, whatever the tank is used for later.
  variety_id uuid not null references public.varieties (id),
  grade_id uuid references public.rice_grades (id),
  is_rice boolean not null,
  bag_kg numeric(8, 2) not null check (bag_kg > 0),
  bags integer not null check (bags > 0),
  qty_kg numeric(14, 2) generated always as (bag_kg * bags) stored,
  packed_at timestamptz not null default now(),
  note text,
  request_id uuid unique,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancelled_by uuid,
  cancel_reason text
);
create index if not exists rice_packings_tank_idx on public.rice_packings (tank_id);
create index if not exists rice_packings_at_idx on public.rice_packings (packed_at desc);

alter table public.rice_tanks enable row level security;
alter table public.rice_tank_fills enable row level security;
alter table public.rice_packings enable row level security;
drop policy if exists rice_tanks_read on public.rice_tanks;
create policy rice_tanks_read on public.rice_tanks for select to authenticated using (public.can_view_production());
drop policy if exists rice_tank_fills_read on public.rice_tank_fills;
create policy rice_tank_fills_read on public.rice_tank_fills for select to authenticated using (public.can_view_production());
drop policy if exists rice_packings_read on public.rice_packings;
create policy rice_packings_read on public.rice_packings for select to authenticated using (public.can_view_production());
-- Written only by the functions below (security definer).

create or replace function public.rice_tank_balance_kg(p_tank uuid)
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce((select sum(qty_kg) from public.rice_tank_fills where tank_id = p_tank and cancelled_at is null), 0)
       - coalesce((select sum(qty_kg) from public.rice_packings where tank_id = p_tank and cancelled_at is null), 0);
$$;

create or replace function public.save_rice_tank(p_id uuid, p_name text, p_capacity_kg numeric, p_variety uuid, p_grade uuid, p_active boolean default true)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  t public.rice_tanks;
  v_id uuid;
begin
  perform public.require_role('admin', 'production_manager');
  if nullif(btrim(p_name), '') is null then raise exception 'Name the tank, e.g. Rice Tank 1.'; end if;
  if p_variety is null then raise exception 'Choose the variety for this tank.'; end if;
  if p_id is null then
    insert into public.rice_tanks (plant_id, name, capacity_kg, variety_id, grade_id)
    values (coalesce((select plant_id from public.profiles where id = auth.uid()), (select id from public.plants order by created_at limit 1)),
            btrim(p_name), p_capacity_kg, p_variety, p_grade)
    returning id into v_id;
    return v_id;
  end if;
  select * into t from public.rice_tanks where id = p_id for update;
  if not found then raise exception 'Tank not found'; end if;
  if (t.variety_id <> p_variety or t.grade_id is distinct from p_grade or not p_active) and public.rice_tank_balance_kg(p_id) >= 1 then
    raise exception 'TANK_NOT_EMPTY: % still holds % kg. Pack it empty before giving it to another variety or grade.', t.name, public.rice_tank_balance_kg(p_id);
  end if;
  update public.rice_tanks set name = btrim(p_name), capacity_kg = p_capacity_kg, variety_id = p_variety, grade_id = p_grade, active = p_active where id = p_id;
  return p_id;
end;
$$;

-- Put milled output into a tank of its own variety. Empty quantity = all that is not in a tank yet.
create or replace function public.fill_rice_tank(p_tank uuid, p_output uuid, p_qty_kg numeric default null, p_request uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  t public.rice_tanks;
  o public.production_batches;
  g public.rice_grades;
  v_id uuid;
  v_left numeric;
  v_qty numeric;
begin
  perform public.require_stage_role('output');
  if p_request is not null then
    select id into v_id from public.rice_tank_fills where request_id = p_request;
    if found then return v_id; end if;
  end if;
  select * into t from public.rice_tanks where id = p_tank and active for update;
  if not found then raise exception 'Choose the rice tank.'; end if;
  select * into o from public.production_batches where id = p_output for update;
  if not found or o.stage <> 'output' or o.status = 'cancelled' then raise exception 'Choose the milled output.'; end if;
  select * into g from public.rice_grades where id = o.grade_id;
  if o.variety_id is distinct from t.variety_id then
    raise exception 'TANK_VARIETY: % is for %, but % is %.', t.name, (select name from public.varieties where id = t.variety_id),
      o.batch_no, coalesce((select name from public.varieties where id = o.variety_id), 'of mixed variety');
  end if;
  if t.grade_id is not null and t.grade_id <> o.grade_id then
    raise exception 'TANK_GRADE: % is for %, not %.', t.name, (select name from public.rice_grades where id = t.grade_id), g.name;
  end if;
  if t.grade_id is null and g.kind <> 'rice' then
    raise exception 'TANK_GRADE: % is a by-product and needs a tank set to it.', g.name;
  end if;
  v_left := o.output_kg - coalesce((select sum(qty_kg) from public.rice_tank_fills where output_id = o.id and cancelled_at is null), 0);
  v_qty := coalesce(p_qty_kg, v_left);
  if v_qty <= 0 or v_qty > v_left then raise exception '% has % kg left to put in a tank.', o.batch_no, v_left; end if;
  if t.capacity_kg is not null and public.rice_tank_balance_kg(t.id) + v_qty > t.capacity_kg then
    raise exception 'TANK_FULL: % holds % kg and has room for % kg more.', t.name, public.rice_tank_balance_kg(t.id), t.capacity_kg - public.rice_tank_balance_kg(t.id);
  end if;
  insert into public.rice_tank_fills (tank_id, output_id, variety_id, qty_kg, request_id) values (t.id, o.id, t.variety_id, v_qty, p_request) returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.pack_from_tank(p_tank uuid, p_bag_kg numeric, p_bags integer, p_packed_at timestamptz default null, p_note text default null, p_request uuid default null)
returns text language plpgsql security definer set search_path = public as $$
declare
  t public.rice_tanks;
  v_no text;
  v_left numeric;
begin
  perform public.require_stage_role('output');
  if p_request is not null then
    select packing_no into v_no from public.rice_packings where request_id = p_request;
    if found then return v_no; end if;
  end if;
  if coalesce(p_bag_kg, 0) <= 0 or coalesce(p_bags, 0) <= 0 then raise exception 'Enter the bag weight and the number of bags.'; end if;
  if p_packed_at > now() + interval '5 minutes' then raise exception 'Packing time cannot be in the future.'; end if;
  select * into t from public.rice_tanks where id = p_tank for update;
  if not found then raise exception 'Choose the rice tank.'; end if;
  v_left := public.rice_tank_balance_kg(t.id);
  if p_bag_kg * p_bags > v_left then
    raise exception 'TANK_SHORT: % has % kg; % bags of % kg need % kg.', t.name, v_left, p_bags, p_bag_kg, p_bag_kg * p_bags;
  end if;
  insert into public.rice_packings (tank_id, variety_id, grade_id, is_rice, bag_kg, bags, packed_at, note, request_id)
  values (t.id, t.variety_id, t.grade_id, coalesce((select kind = 'rice' from public.rice_grades where id = t.grade_id), true),
          p_bag_kg, p_bags, coalesce(p_packed_at, now()), nullif(btrim(p_note), ''), p_request)
  returning packing_no into v_no;
  return v_no;
end;
$$;

create or replace function public.cancel_packing(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.require_role('admin', 'production_manager');
  if nullif(btrim(p_reason), '') is null then raise exception 'A reason is required.'; end if;
  update public.rice_packings set cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = btrim(p_reason) where id = p_id and cancelled_at is null;
  if not found then raise exception 'Packing not found or already cancelled.'; end if;
end;
$$;

create or replace function public.cancel_tank_fill(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare
  f public.rice_tank_fills;
begin
  perform public.require_role('admin', 'production_manager');
  if nullif(btrim(p_reason), '') is null then raise exception 'A reason is required.'; end if;
  select * into f from public.rice_tank_fills where id = p_id and cancelled_at is null;
  if not found then raise exception 'Entry not found or already cancelled.'; end if;
  perform 1 from public.rice_tanks where id = f.tank_id for update;
  if public.rice_tank_balance_kg(f.tank_id) < f.qty_kg then raise exception 'This rice is already packed. Cancel the packing first.'; end if;
  update public.rice_tank_fills set cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = btrim(p_reason)
   where id = p_id and cancelled_at is null;
end;
$$;

-- An output that is in a tank cannot be cancelled, or corrected below what the tank took.
create or replace function public.output_in_tank_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_in numeric;
begin
  select coalesce(sum(qty_kg), 0) into v_in from public.rice_tank_fills where output_id = new.id and cancelled_at is null;
  if v_in > 0 and (new.status = 'cancelled' or new.output_kg < v_in) then
    raise exception '% has % kg in a rice tank. Take it out of the tank first (Production -> Rice tanks & packing).', new.batch_no, v_in;
  end if;
  return new;
end;
$$;
drop trigger if exists output_in_tank_guard on public.production_batches;
create trigger output_in_tank_guard before update on public.production_batches
  for each row when (new.stage = 'output' and (new.status is distinct from old.status or new.output_kg is distinct from old.output_kg))
  execute function public.output_in_tank_guard();

-- ---------------------------------------------------------------------------
-- Tanks with what they hold, and the recovery of each variety
-- ---------------------------------------------------------------------------
create or replace function public.rice_tank_status()
returns table (tank_id uuid, name text, capacity_kg numeric, variety_id uuid, variety text, rice_length text, grade_id uuid, grade text, active boolean, balance_kg numeric)
language sql stable security definer set search_path = public as $$
  select t.id, t.name, t.capacity_kg, t.variety_id, v.name, v.rice_length, t.grade_id, g.name, t.active, public.rice_tank_balance_kg(t.id)
  from public.rice_tanks t join public.varieties v on v.id = t.variety_id left join public.rice_grades g on g.id = t.grade_id
  where public.can_view_production()
  order by t.active desc, t.name;
$$;

-- Milled outputs not (fully) in a tank yet.
create or replace function public.outputs_for_tanks()
returns table (output_id uuid, batch_no text, variety_id uuid, variety text, grade_id uuid, grade text, kind text, left_kg numeric, produced_at timestamptz)
language sql stable security definer set search_path = public as $$
  select * from (
    select b.id, b.batch_no, b.variety_id, v.name, b.grade_id, g.name, g.kind,
           b.output_kg - coalesce((select sum(f.qty_kg) from public.rice_tank_fills f where f.output_id = b.id and f.cancelled_at is null), 0) as left_kg, b.ended_at
    from public.production_batches b join public.varieties v on v.id = b.variety_id join public.rice_grades g on g.id = b.grade_id
    where b.stage = 'output' and b.status <> 'cancelled' and b.ended_at > now() - interval '60 days' and public.can_view_production()
  ) x where x.left_kg >= 1
  order by x.ended_at desc limit 200;
$$;

-- Paddy = input of the milling batches finished in the period; rice = the rice grades recorded from them;
-- packed = rice bags packed in the period.
create or replace function public.variety_recovery(p_from date, p_to date)
returns table (variety_id uuid, variety text, rice_length text, standard_pct numeric, paddy_kg numeric, rice_kg numeric, by_product_kg numeric,
               packed_kg numeric, in_tanks_kg numeric)
language plpgsql stable security definer set search_path = public as $$
declare
  v_from timestamptz := p_from::timestamp at time zone 'Asia/Kolkata';
  v_to timestamptz := (p_to + 1)::timestamp at time zone 'Asia/Kolkata';
begin
  if not public.can_view_production() then
    raise exception 'PERMISSION_DENIED: your role is not allowed to perform this action' using errcode = '42501';
  end if;
  return query
  with mill as (
    select b.id, b.variety_id as vid, b.input_kg from public.production_batches b
    where b.stage = 'milling' and b.status in ('completed', 'consumed') and b.ended_at >= v_from and b.ended_at < v_to
  ), paddy as (
    select vid, sum(input_kg) as kg from mill group by vid
  ), made as (
    select m.vid, sum(i.qty_kg) filter (where g.kind = 'rice') as rice, sum(i.qty_kg) filter (where g.kind <> 'rice') as other
    from mill m join public.batch_inputs i on i.parent_id = m.id
    join public.production_batches o on o.id = i.child_id and o.stage = 'output' and o.status <> 'cancelled'
    join public.rice_grades g on g.id = o.grade_id
    group by m.vid
  ), pack as (
    select p.variety_id as vid, sum(p.qty_kg) as kg from public.rice_packings p
    where p.is_rice and p.cancelled_at is null and p.packed_at >= v_from and p.packed_at < v_to group by p.variety_id
  ), tank as (
    select t.variety_id as vid, sum(public.rice_tank_balance_kg(t.id)) as kg
    from public.rice_tanks t left join public.rice_grades g on g.id = t.grade_id
    where coalesce(g.kind, 'rice') = 'rice' group by t.variety_id
  )
  select v.id, coalesce(v.name, 'Mixed varieties'), v.rice_length,
         coalesce((select sum(s.std_pct) from public.variety_output_standards s join public.rice_grades g on g.id = s.grade_id and g.kind = 'rice' and g.active
                   where s.variety_id = v.id), v.est_yield_pct),
         coalesce(paddy.kg, 0), coalesce(made.rice, 0), coalesce(made.other, 0), coalesce(pack.kg, 0), coalesce(tank.kg, 0)
  from (select vid from paddy union select vid from pack union select vid from tank where kg >= 1) k
  left join public.varieties v on v.id = k.vid
  left join paddy on paddy.vid is not distinct from k.vid
  left join made on made.vid is not distinct from k.vid
  left join pack on pack.vid = k.vid
  left join tank on tank.vid = k.vid
  order by v.name nulls last;
end;
$$;

drop trigger if exists audit_rice_tanks on public.rice_tanks;
create trigger audit_rice_tanks after insert or update on public.rice_tanks for each row execute function public.audit_trigger();
drop trigger if exists audit_rice_tank_fills on public.rice_tank_fills;
create trigger audit_rice_tank_fills after insert or update on public.rice_tank_fills for each row execute function public.audit_trigger();
drop trigger if exists audit_rice_packings on public.rice_packings;
create trigger audit_rice_packings after insert or update on public.rice_packings for each row execute function public.audit_trigger();

do $$
declare f text;
begin
  foreach f in array array[
    'set_variety_recovery(uuid, text, numeric)', 'assign_tank_variety(uuid, uuid)', 'rice_tank_balance_kg(uuid)',
    'save_rice_tank(uuid, text, numeric, uuid, uuid, boolean)', 'fill_rice_tank(uuid, uuid, numeric, uuid)',
    'pack_from_tank(uuid, numeric, integer, timestamptz, text, uuid)', 'cancel_packing(uuid, text)', 'cancel_tank_fill(uuid, text)',
    'rice_tank_status()', 'outputs_for_tanks()', 'variety_recovery(date, date)'] loop
    execute 'revoke execute on function public.' || f || ' from public, anon';
    execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
end $$;


commit;
