-- Migration 20261202000038 (POs by vehicle; accountant approves the PO deduction). Run once in the Supabase SQL Editor.
begin;

-- ==== 20261202000038_vehicle_po.sql
-- POs by vehicle (client, 2 Dec 2026).
--
-- Brokers often book a sauda as vehicles, not weight: "1 trala hybrid @2225",
-- "Dhan 3 trali 2200". Such a PO line records the vehicle type and how many, and an
-- estimated weight per vehicle (by default the middle of the type's range):
--   Pickup 50-60 q -> 55 q   Trali 80-100 q -> 90 q   Trala 100-200 q -> 150 q   Truck 250-350 q -> 300 q
-- The estimate is a setting (vehicle_kg_<type>) and can be changed on each PO line.
--
-- When a truck on such a PO is posted, the PO goes down by ONE vehicle and its estimated
-- weight, not by the truck's actual weight. The slip still pays the actual weight at the
-- PO's rate. The deduction waits for the accountant: Approve, or move it to another PO
-- first. A slip cannot be approved while its PO deduction is waiting.
-- A truck on a vehicle PO with no vehicles left is flagged (like going over a weight PO).

insert into public.calc_settings (key, value, description) values
  ('vehicle_kg_pickup', 5500, 'PO by vehicle: estimated kg per pickup (50-60 q)'),
  ('vehicle_kg_trali', 9000, 'PO by vehicle: estimated kg per trali (80-100 q)'),
  ('vehicle_kg_trala', 15000, 'PO by vehicle: estimated kg per trala (100-200 q)'),
  ('vehicle_kg_truck', 30000, 'PO by vehicle: estimated kg per truck (250-350 q)')
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- 1. PO line by vehicle
-- ---------------------------------------------------------------------------
alter table public.po_lines add column if not exists vehicle_type text;
alter table public.po_lines add column if not exists vehicle_count integer;
alter table public.po_lines add column if not exists kg_per_vehicle numeric(14, 2);
alter table public.po_lines drop constraint if exists po_lines_vehicle_check;
alter table public.po_lines add constraint po_lines_vehicle_check check (
  (vehicle_type is null and vehicle_count is null)
  or (vehicle_type in ('pickup', 'trali', 'trala', 'truck') and vehicle_count > 0 and kg_per_vehicle > 0));
comment on column public.po_lines.vehicle_type is 'Set when the sauda is booked as vehicles (pickup / trali / trala / truck); each truck then takes one vehicle off the PO.';

-- The ordered weight of a vehicle line is always count x estimate.
create or replace function public.po_line_vehicle_fill()
returns trigger language plpgsql as $$
begin
  if new.vehicle_type is not null then
    if new.vehicle_type not in ('pickup', 'trali', 'trala', 'truck') then
      raise exception 'The vehicle must be pickup, trali, trala or truck (not %).', new.vehicle_type;
    end if;
    new.kg_per_vehicle := coalesce(new.kg_per_vehicle, public.calc_setting('vehicle_kg_' || new.vehicle_type, null::numeric));
    if new.kg_per_vehicle is null then raise exception 'No estimated weight for %.', new.vehicle_type; end if;
    new.ordered_kg := new.vehicle_count * new.kg_per_vehicle;
  else
    new.vehicle_count := null;
    new.kg_per_vehicle := null;
  end if;
  return new;
end;
$$;
drop trigger if exists po_line_vehicle_fill on public.po_lines;
create trigger po_line_vehicle_fill before insert or update on public.po_lines
  for each row execute function public.po_line_vehicle_fill();

-- ---------------------------------------------------------------------------
-- 2. Allocation: what the PO goes down by, and the accountant's approval
-- ---------------------------------------------------------------------------
alter table public.qc_inbound_po_alloc add column if not exists po_kg numeric(14, 2);
alter table public.qc_inbound_po_alloc add column if not exists vehicles integer not null default 0;
alter table public.qc_inbound_po_alloc add column if not exists needs_approval boolean not null default false;
alter table public.qc_inbound_po_alloc add column if not exists approved_at timestamptz;
alter table public.qc_inbound_po_alloc add column if not exists approved_by uuid references public.profiles (id);
update public.qc_inbound_po_alloc set po_kg = kg where po_kg is null;
alter table public.qc_inbound_po_alloc alter column po_kg set not null;
comment on column public.qc_inbound_po_alloc.kg is 'Actual weight charged at this PO''s rate.';
comment on column public.qc_inbound_po_alloc.po_kg is 'What the PO goes down by: the actual weight, or one vehicle''s estimate on a vehicle PO.';

-- Fills the truck's POs in order.
-- * Weight PO: takes what it has left; the last one takes the rest (beyond its balance = over_kg).
-- * Vehicle PO: takes the whole rest of the truck as ONE vehicle (po_kg = the estimate). One
--   with no vehicles left is skipped, unless it is the last: then the truck is over (flagged).
create or replace function public.allocate_qc_po(p_qc uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  q public.qc_inbound;
  t public.weighbridge_tickets;
  r record;
  pl public.po_lines;
  v_list uuid[];
  v_left numeric;
  v_bal numeric;
  v_take numeric;
  v_veh_left integer;
  n integer;
  i integer;
begin
  select * into q from public.qc_inbound where id = p_qc;
  select * into t from public.weighbridge_tickets where id = q.ticket_id;
  delete from public.qc_inbound_po_alloc where qc_id = p_qc;

  for r in select * from public.qc_inbound_lines where qc_id = p_qc and po_line_id is not null order by line_no loop
    if t.po_line_ids is not null and t.po_line_ids[1] = r.po_line_id then
      select array_agg(u.line_id order by u.i) into v_list
      from unnest(t.po_line_ids) with ordinality u(line_id, i)
      join public.po_lines x on x.id = u.line_id
      where x.variety_id = r.variety_id;
    end if;
    if v_list is null or cardinality(v_list) = 0 then v_list := array[r.po_line_id]; end if;

    v_left := coalesce(r.accepted_kg, r.line_net_kg, 0);
    n := cardinality(v_list);
    for i in 1 .. n loop
      select * into pl from public.po_lines where id = v_list[i];
      if pl.vehicle_type is not null then
        v_veh_left := pl.vehicle_count - coalesce((
          select sum(a.vehicles) from public.qc_inbound_po_alloc a join public.qc_inbound q2 on q2.id = a.qc_id
          where a.po_line_id = pl.id and (q2.status = 'posted' or a.qc_id = p_qc)), 0);
        continue when v_veh_left <= 0 and i < n;
        if v_left > 0 then
          insert into public.qc_inbound_po_alloc (qc_id, qc_line_id, po_line_id, seq, kg, po_kg, vehicles, over_kg, needs_approval)
          values (p_qc, r.id, pl.id, i, v_left, pl.kg_per_vehicle, 1,
                  case when v_veh_left <= 0 then v_left else 0 end, true);
        end if;
        v_left := 0;
        exit;
      end if;

      v_bal := greatest(0, pl.ordered_kg - coalesce((
        select sum(a.po_kg) from public.qc_inbound_po_alloc a join public.qc_inbound q2 on q2.id = a.qc_id
        where a.po_line_id = pl.id and (q2.status = 'posted' or a.qc_id = p_qc)), 0));
      v_take := case when i < n then least(v_left, v_bal) else v_left end;
      if v_take > 0 then
        insert into public.qc_inbound_po_alloc (qc_id, qc_line_id, po_line_id, seq, kg, po_kg, over_kg)
        values (p_qc, r.id, pl.id, i, v_take, v_take, case when i = n then greatest(0, v_take - v_bal) else 0 end);
      end if;
      v_left := v_left - v_take;
      exit when v_left <= 0;
    end loop;
    v_list := null;
  end loop;
end;
$$;
revoke execute on function public.allocate_qc_po(uuid) from public, anon, authenticated;

-- PO balances: the PO goes down by po_kg (waiting deductions count too, so the weighbridge
-- never books a vehicle twice). New columns at the end.
create or replace view public.po_line_balances with (security_invoker = true) as
select
  l.id as po_line_id,
  l.po_id,
  l.line_no,
  l.variety_id,
  l.ordered_kg,
  l.rate_per_qtl,
  coalesce((select sum(a.po_kg) from public.qc_inbound_po_alloc a join public.qc_inbound q on q.id = a.qc_id
            where a.po_line_id = l.id and q.status = 'posted'), 0)::numeric as accepted_kg,
  coalesce((select sum(ql.rejected_kg) from public.qc_inbound_lines ql join public.qc_inbound q on q.id = ql.qc_id
            where ql.po_line_id = l.id and q.status = 'posted'), 0)::numeric as rejected_kg,
  coalesce((select sum(ql.moisture_deduction_kg) from public.qc_inbound_lines ql join public.qc_inbound q on q.id = ql.qc_id
            where ql.po_line_id = l.id and q.status = 'posted'), 0)::numeric as moisture_deduction_kg,
  (select count(distinct q.id) from public.qc_inbound_lines ql join public.qc_inbound q on q.id = ql.qc_id
    where ql.po_line_id = l.id and q.status = 'submitted') as pending_receipts,
  l.ordered_kg - coalesce((select sum(a.po_kg) from public.qc_inbound_po_alloc a join public.qc_inbound q on q.id = a.qc_id
                           where a.po_line_id = l.id and q.status = 'posted'), 0)::numeric as remaining_kg,
  l.vehicle_type,
  l.vehicle_count,
  l.kg_per_vehicle,
  coalesce((select sum(a.vehicles) from public.qc_inbound_po_alloc a join public.qc_inbound q on q.id = a.qc_id
            where a.po_line_id = l.id and q.status = 'posted'), 0)::integer as vehicles_used,
  (select count(*) from public.qc_inbound_po_alloc a join public.qc_inbound q on q.id = a.qc_id
    where a.po_line_id = l.id and q.status = 'posted' and a.needs_approval and a.approved_at is null)::integer as awaiting_approval
from public.po_lines l;

-- The weighbridge's sauda list gains the vehicle columns (return type changes, so drop first).
drop function if exists public.weighbridge_open_saudas(text);
create function public.weighbridge_open_saudas(p_direction text default 'inbound')
returns table (line_id uuid, order_no text, party_id uuid, party text, broker_id uuid, broker text,
               variety_id uuid, variety text, ordered_kg numeric, remaining_kg numeric, order_date date,
               vehicle_type text, vehicle_count integer, vehicles_left integer)
language sql stable security definer set search_path = public as $$
  select l.id, po.po_no, po.supplier_id, pa.name, po.broker_id, br.name, l.variety_id, v.name,
         l.ordered_kg, b.remaining_kg, po.order_date,
         l.vehicle_type, l.vehicle_count, case when l.vehicle_type is not null then l.vehicle_count - b.vehicles_used end
  from public.purchase_orders po
  join public.po_lines l on l.po_id = po.id
  join public.po_line_balances b on b.po_line_id = l.id
  join public.varieties v on v.id = l.variety_id
  left join public.parties pa on pa.id = po.supplier_id
  left join public.brokers br on br.id = po.broker_id
  where p_direction = 'inbound' and po.status = 'open'
    and public.has_role('admin', 'management', 'weighbridge_operator', 'commercial', 'qc_head', 'qc_unloading')
  union all
  select l.id, so.so_no, so.customer_id, pa.name, so.broker_id, br.name, l.variety_id, v.name,
         l.ordered_kg, null::numeric, so.order_date, null::text, null::integer, null::integer
  from public.sales_orders so
  join public.so_lines l on l.so_id = so.id
  join public.varieties v on v.id = l.variety_id
  left join public.parties pa on pa.id = so.customer_id
  left join public.brokers br on br.id = so.broker_id
  where p_direction = 'outbound' and so.status = 'open'
    and public.has_role('admin', 'management', 'weighbridge_operator', 'commercial', 'qc_head', 'qc_unloading')
  order by 11 desc, 2, 7;
$$;
revoke execute on function public.weighbridge_open_saudas(text) from public, anon;
grant execute on function public.weighbridge_open_saudas(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. The slip: split, blended rate (on actual weight) and flag
-- ---------------------------------------------------------------------------
create or replace function public.slip_apply_po_split(p_slip uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  s public.purchase_slips;
  v_split jsonb;
  v_rate numeric;
  v_over numeric;
  v_allow numeric := public.calc_setting('po_over_allowance_kg', 1000);
  v_last record;
  v_prev text := coalesce(current_setting('app.via_rpc', true), 'off');
  fq text := 'FM999999990.00';
begin
  select * into s from public.purchase_slips where id = p_slip;
  if not found then return; end if;

  select jsonb_agg(jsonb_build_object('po_no', po.po_no, 'kg', a.kg, 'rate', pl.rate_per_qtl, 'over_kg', a.over_kg,
                                      'po_kg', a.po_kg, 'vehicle_type', pl.vehicle_type, 'vehicles', a.vehicles) order by l.line_no, a.seq),
         round(sum(a.kg * pl.rate_per_qtl) filter (where pl.rate_per_qtl is not null)
               / nullif(sum(a.kg) filter (where pl.rate_per_qtl is not null), 0), 2),
         coalesce(sum(a.over_kg), 0)
    into v_split, v_rate, v_over
  from public.qc_inbound_po_alloc a
  join public.qc_inbound_lines l on l.id = a.qc_line_id
  join public.po_lines pl on pl.id = a.po_line_id
  join public.purchase_orders po on po.id = pl.po_id
  where a.qc_id = s.qc_id;
  if v_split is null then return; end if;

  select po.po_no, pl.rate_per_qtl, pl.vehicle_type, pl.vehicle_count, a.kg, a.over_kg into v_last
  from public.qc_inbound_po_alloc a
  join public.po_lines pl on pl.id = a.po_line_id
  join public.purchase_orders po on po.id = pl.po_id
  where a.qc_id = s.qc_id and a.over_kg > 0
  order by a.over_kg desc limit 1;

  perform set_config('app.via_rpc', 'on', true);
  update public.purchase_slips
     set po_split = v_split,
         rate_per_qtl = coalesce(v_rate, rate_per_qtl),
         flagged = v_over > v_allow,
         flag_reason = case
           when v_over <= v_allow then null
           when v_last.vehicle_type is not null then format(
             '%s has no %s left (all %s used). This truck (%s q) is charged at %s''s rate ₹%s/q for now; check the PO and the rate before approving.',
             v_last.po_no, v_last.vehicle_type, v_last.vehicle_count, to_char(v_last.kg / 100, fq), v_last.po_no, coalesce(v_last.rate_per_qtl::text, '—'))
           else format(
             '%s q over the PO balance (allowance %s q): %s had %s q left and took %s q. Charged at %s''s rate ₹%s/q for now; check the rate before approving.',
             to_char(v_over / 100, fq), to_char(v_allow / 100, fq), v_last.po_no,
             to_char(greatest(0, v_last.kg - v_last.over_kg) / 100, fq), to_char(v_last.kg / 100, fq),
             v_last.po_no, coalesce(v_last.rate_per_qtl::text, '—')) end
   where id = p_slip;
  perform set_config('app.via_rpc', v_prev, true);
end;
$$;
revoke execute on function public.slip_apply_po_split(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. The accountant: see, approve, or move the PO deduction
-- ---------------------------------------------------------------------------
create or replace function public.slip_po_deductions(p_slip uuid)
returns table (alloc_id uuid, po_line_id uuid, po_no text, party text, variety text, rate_per_qtl numeric,
               kg numeric, po_kg numeric, over_kg numeric, vehicle_type text, vehicles integer,
               vehicle_count integer, vehicles_used integer, remaining_kg numeric,
               needs_approval boolean, approved_at timestamptz, approved_by_name text)
language sql stable security definer set search_path = public as $$
  select a.id, pl.id, po.po_no, pa.name, v.name, pl.rate_per_qtl, a.kg, a.po_kg, a.over_kg, pl.vehicle_type, a.vehicles,
         pl.vehicle_count, b.vehicles_used, b.remaining_kg, a.needs_approval, a.approved_at,
         (select coalesce(full_name, email) from public.profiles where id = a.approved_by)
  from public.purchase_slips s
  join public.qc_inbound_po_alloc a on a.qc_id = s.qc_id
  join public.po_lines pl on pl.id = a.po_line_id
  join public.purchase_orders po on po.id = pl.po_id
  join public.po_line_balances b on b.po_line_id = pl.id
  join public.varieties v on v.id = pl.variety_id
  left join public.parties pa on pa.id = po.supplier_id
  where s.id = p_slip and public.can_view_slips()
  order by a.seq;
$$;
revoke execute on function public.slip_po_deductions(uuid) from public, anon;
grant execute on function public.slip_po_deductions(uuid) to authenticated;

-- Open PO lines this truck could be moved to (same variety), with what they have left.
create or replace function public.slip_po_choices(p_slip uuid)
returns table (po_line_id uuid, po_no text, party text, broker text, rate_per_qtl numeric, remaining_kg numeric,
               vehicle_type text, vehicle_count integer, vehicles_left integer)
language sql stable security definer set search_path = public as $$
  select pl.id, po.po_no, pa.name, br.name, pl.rate_per_qtl, b.remaining_kg,
         pl.vehicle_type, pl.vehicle_count, case when pl.vehicle_type is not null then pl.vehicle_count - b.vehicles_used end
  from public.purchase_slips s
  join public.po_lines pl on pl.variety_id in (select l.variety_id from public.qc_inbound_lines l where l.qc_id = s.qc_id)
  join public.purchase_orders po on po.id = pl.po_id and po.status = 'open'
  join public.po_line_balances b on b.po_line_id = pl.id
  left join public.parties pa on pa.id = po.supplier_id
  left join public.brokers br on br.id = po.broker_id
  where s.id = p_slip and public.can_view_slips()
  order by po.order_date desc, po.po_no;
$$;
revoke execute on function public.slip_po_choices(uuid) from public, anon;
grant execute on function public.slip_po_choices(uuid) to authenticated;

-- QC entries whose vehicle-PO deduction waits for the accountant (for the slips list).
create or replace function public.slips_awaiting_po_check()
returns setof uuid language sql stable security definer set search_path = public as $$
  select distinct a.qc_id from public.qc_inbound_po_alloc a join public.qc_inbound q on q.id = a.qc_id
  where q.status = 'posted' and a.needs_approval and a.approved_at is null and public.can_view_slips();
$$;
revoke execute on function public.slips_awaiting_po_check() from public, anon;
grant execute on function public.slips_awaiting_po_check() to authenticated;

create or replace function public.approve_po_deduction(p_slip uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  s public.purchase_slips;
begin
  perform public.require_slip_editor();
  select * into s from public.purchase_slips where id = p_slip;
  if not found then raise exception 'Slip not found'; end if;
  if s.status = 'cancelled' then raise exception 'Slip % is cancelled.', s.slip_no; end if;
  update public.qc_inbound_po_alloc set approved_at = now(), approved_by = auth.uid()
   where qc_id = s.qc_id and needs_approval and approved_at is null;
end;
$$;
revoke execute on function public.approve_po_deduction(uuid) from public, anon;
grant execute on function public.approve_po_deduction(uuid) to authenticated;

-- Moves the truck to another PO line (same variety, open). The deduction is worked out
-- again and waits for approval; a draft or final slip takes the new rate.
create or replace function public.move_po_deduction(p_slip uuid, p_po_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  s public.purchase_slips;
  q public.qc_inbound;
  pl public.po_lines;
  po public.purchase_orders;
begin
  perform public.require_slip_editor();
  select * into s from public.purchase_slips where id = p_slip;
  if not found then raise exception 'Slip not found'; end if;
  if s.status not in ('draft', 'final') then
    raise exception 'Slip % is %; cancel its payment first to change the PO.', s.slip_no, s.status;
  end if;
  select * into q from public.qc_inbound where id = s.qc_id;
  select * into pl from public.po_lines where id = p_po_line;
  if not found then raise exception 'That purchase order line was not found.'; end if;
  select * into po from public.purchase_orders where id = pl.po_id;
  if po.status <> 'open' then raise exception 'Purchase order % is %, not open.', po.po_no, po.status; end if;
  if not exists (select 1 from public.qc_inbound_lines where qc_id = q.id and variety_id = pl.variety_id) then
    raise exception 'Purchase order % is for another variety than this truck.', po.po_no;
  end if;

  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', format('PO changed to %s by the accountant on slip %s', po.po_no, s.slip_no), true);
  update public.qc_inbound_lines set po_line_id = p_po_line where qc_id = q.id and variety_id = pl.variety_id;
  update public.weighbridge_tickets set po_line_id = p_po_line, po_line_ids = array[p_po_line] where id = q.ticket_id;
  perform public.allocate_qc_po(q.id);
  perform public.slip_apply_po_split(s.id);
  perform public.slip_recalc(s.id);
  perform set_config('app.via_rpc', 'off', true);
end;
$$;
revoke execute on function public.move_po_deduction(uuid, uuid) from public, anon;
grant execute on function public.move_po_deduction(uuid, uuid) to authenticated;

-- A slip is not approved (draft -> final) while its PO deduction waits.
create or replace function public.purchase_slip_po_check_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'final' and old.status = 'draft' and exists (
       select 1 from public.qc_inbound_po_alloc where qc_id = new.qc_id and needs_approval and approved_at is null) then
    raise exception 'Approve the PO deduction of % first (the truck was booked on a vehicle PO).', new.slip_no;
  end if;
  return new;
end;
$$;
drop trigger if exists purchase_slip_po_check on public.purchase_slips;
create trigger purchase_slip_po_check before update of status on public.purchase_slips
  for each row execute function public.purchase_slip_po_check_guard();

commit;
