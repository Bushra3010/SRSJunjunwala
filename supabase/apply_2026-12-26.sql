-- Migrations 20261226000053 to 56: rice length from the grader, opening stock and slip format, QC before the sauda, paddy / rice categories.
-- Needs apply_2026-12-25.sql first. Run once in the Supabase SQL Editor.
begin;

-- ==== 20261226000053_grader_length.sql
-- Rice length is made by the grader, not by the soaking tank (client, 26 Dec 2026).
--
--  * Soaking tanks take whatever paddy is being unloaded; a tank is no longer assigned to a variety.
--  * After dehusking, the grader is set to one length (6.8, 6.7...) at a time. The foreman records the
--    change (grader_runs); each output then carries its length. The length is one of the varieties sold.
--  * A rice tank holds one length at a time. An empty tank takes the next length by itself; a tank with
--    rice in it refuses another. If the count differs, the tank can be set to the real quantity.
--  * Recovery and the standard % are per length made.

-- ---------------------------------------------------------------------------
-- Soaking tanks: no variety of their own
-- ---------------------------------------------------------------------------
create or replace function public.production_variety_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_other text;
begin
  if tg_op = 'UPDATE' and new.stage = 'steaming' and new.target_dryer_id is not null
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
drop function if exists public.assign_tank_variety(uuid, uuid);
alter table public.production_equipment drop column if exists variety_id;

-- ---------------------------------------------------------------------------
-- Grader setting
-- ---------------------------------------------------------------------------
create table if not exists public.grader_runs (
  id uuid primary key default gen_random_uuid(),
  line_id uuid not null references public.production_equipment (id),
  variety_id uuid not null references public.varieties (id),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  set_by uuid default auth.uid(),
  check (ended_at is null or ended_at >= started_at)
);
create unique index if not exists grader_runs_current on public.grader_runs (line_id) where ended_at is null;
create index if not exists grader_runs_started_idx on public.grader_runs (line_id, started_at desc);
alter table public.grader_runs enable row level security;
drop policy if exists grader_runs_read on public.grader_runs;
create policy grader_runs_read on public.grader_runs for select to authenticated using (public.can_view_production());
drop trigger if exists audit_grader_runs on public.grader_runs;
create trigger audit_grader_runs after insert or update on public.grader_runs for each row execute function public.audit_trigger();

create or replace function public.set_grader(p_line uuid, p_variety uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.require_stage_role('milling');
  perform 1 from public.production_equipment where id = p_line and kind = 'mill_line' for update;
  if not found then raise exception 'Mill line not found'; end if;
  if not exists (select 1 from public.varieties where id = p_variety and active) then raise exception 'Choose the rice length.'; end if;
  if exists (select 1 from public.grader_runs where line_id = p_line and ended_at is null and variety_id = p_variety) then return; end if;
  update public.grader_runs set ended_at = now() where line_id = p_line and ended_at is null;
  insert into public.grader_runs (line_id, variety_id) values (p_line, p_variety);
end;
$$;

create or replace function public.grader_variety_at(p_line uuid, p_at timestamptz)
returns uuid language sql stable security definer set search_path = public as $$
  select variety_id from public.grader_runs
  where line_id = p_line and started_at <= p_at and (ended_at is null or ended_at >= p_at)
  order by started_at desc limit 1;
$$;

-- Standard rice % of a variety / length: its rice grades added up, else its single %.
create or replace function public.variety_rice_pct(p_variety uuid)
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce(nullif((select sum(s.std_pct) from public.variety_output_standards s join public.rice_grades g on g.id = s.grade_id
                          where s.variety_id = p_variety and g.kind = 'rice' and g.active), 0),
                  (select est_yield_pct from public.varieties where id = p_variety));
$$;

create or replace function public.milling_standard_output_kg(p_id uuid)
returns numeric
language plpgsql stable security definer set search_path = public
as $$
declare
  b public.production_batches;
  v_variety uuid;
  v_pct numeric;
begin
  select * into b from public.production_batches where id = p_id;
  if not found or b.stage <> 'milling' then return null; end if;
  -- Rice length(s) the grader was set to while this batch ran, by time; else the paddy variety's own standard.
  select sum(public.variety_rice_pct(r.variety_id) * x.secs) / nullif(sum(x.secs), 0) into v_pct
  from public.grader_runs r
  cross join lateral (select greatest(extract(epoch from least(coalesce(r.ended_at, 'infinity'), coalesce(b.ended_at, now()), now())
                                                        - greatest(r.started_at, b.started_at)), 0) as secs) x
  where r.line_id = b.equipment_id and x.secs > 0 and public.variety_rice_pct(r.variety_id) > 0;
  if v_pct > 0 then return round(b.input_kg * v_pct / 100, 2); end if;
  v_variety := b.variety_id;
  -- A batch from one feed tank normally has one variety; for older mixed batches use the main input's.
  if v_variety is null then
    select p.variety_id into v_variety
    from public.batch_inputs i join public.production_batches p on p.id = i.parent_id
    where i.child_id = p_id and p.variety_id is not null
    order by i.qty_kg desc limit 1;
  end if;
  if v_variety is null then return null; end if;
  select sum(s.std_pct) into v_pct
  from public.variety_output_standards s join public.rice_grades g on g.id = s.grade_id
  where s.variety_id = v_variety and g.kind = 'rice' and g.active;
  if coalesce(v_pct, 0) <= 0 then
    select est_yield_pct into v_pct from public.varieties where id = v_variety;
  end if;
  if coalesce(v_pct, 0) <= 0 then return null; end if;
  return round(b.input_kg * v_pct / 100, 2);
end;
$$;

-- One more argument, so the old version goes first (otherwise both would exist).
drop function if exists public.record_production_output(uuid, uuid, numeric, timestamptz, uuid, text, text);
create or replace function public.record_production_output(
  p_milling uuid, p_grade uuid, p_qty_kg numeric, p_produced_at timestamptz default null,
  p_request uuid default null, p_remarks text default null, p_authorization text default null,
  p_rice_variety uuid default null)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  m public.production_batches;
  v_id uuid;
  v_avail numeric;
  v_auth boolean := false;
  v_at timestamptz;
  v_rice uuid;
begin
  perform public.require_stage_role('output');
  if p_request is not null then
    select id into v_id from public.production_batches where request_id = p_request;
    if found then return v_id; end if;
  end if;
  select * into m from public.production_batches where id = p_milling for update;
  if not found or m.stage <> 'milling' then raise exception 'Milling batch not found'; end if;
  if m.status = 'running' then raise exception 'INCOMPLETE_BATCH: complete milling batch % before recording outputs.', m.batch_no; end if;
  if m.status = 'cancelled' then raise exception '% is cancelled.', m.batch_no; end if;
  if not exists (select 1 from public.rice_grades where id = p_grade and active) then raise exception 'Choose a rice grade.'; end if;
  if coalesce(p_qty_kg, 0) <= 0 then raise exception 'Enter the output quantity.'; end if;
  v_avail := coalesce(m.output_kg, 0) - public.batch_consumed_kg(m.id);
  if p_qty_kg > v_avail then
    if nullif(btrim(p_authorization), '') is null or not public.has_role('admin', 'production_manager') then
      raise exception 'OVER_ALLOCATION: milling batch % has % kg not yet assigned to a grade; % kg entered.', m.batch_no, v_avail, p_qty_kg;
    end if;
    v_auth := true;
  end if;
  v_at := coalesce(p_produced_at, m.ended_at, now());
  -- The length the grader was set to, unless the operator says otherwise.
  v_rice := coalesce(p_rice_variety, public.grader_variety_at(m.equipment_id, v_at), m.variety_id);

  perform set_config('app.via_rpc', 'on', true);
  insert into public.production_batches
    (batch_no, stage, plant_id, status, variety_id, grade_id, output_kg, output_qty_status, quality_status,
     started_at, ended_at, authorization_reason, authorized_by, request_id, remarks, completed_by)
  values
    (public.next_batch_no('output'), 'output', m.plant_id, 'completed', v_rice, p_grade, p_qty_kg, 'entered', 'pending',
     v_at, v_at, case when v_auth then btrim(p_authorization) end, case when v_auth then auth.uid() end, p_request, p_remarks, auth.uid())
  returning id into v_id;
  insert into public.batch_inputs (child_id, parent_id, qty_kg) values (v_id, m.id, p_qty_kg);
  perform public.prod_ledger(m.id, 'consumed', -p_qty_kg, null, v_id);
  perform public.prod_ledger(v_id, 'output', p_qty_kg, 'entered', m.id);
  perform public.prod_event(m.id, 'output_recorded', p_qty_kg, v_id, (select name from public.rice_grades where id = p_grade), v_at);
  perform public.prod_event(v_id, 'output_recorded', p_qty_kg, m.id, (select name from public.rice_grades where id = p_grade), v_at);
  perform public.refresh_batch_status(m.id);
  perform set_config('app.via_rpc', 'off', true);
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Rice tanks: one length at a time
-- ---------------------------------------------------------------------------
alter table public.rice_tanks alter column variety_id drop not null;

create table if not exists public.rice_tank_adjustments (
  id uuid primary key default gen_random_uuid(),
  tank_id uuid not null references public.rice_tanks (id),
  variety_id uuid references public.varieties (id),
  kind text not null check (kind in ('count', 'opening', 'opening_cancelled', 'residue')),
  qty_kg numeric(14, 2) not null check (qty_kg <> 0),
  note text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists rice_tank_adjustments_tank_idx on public.rice_tank_adjustments (tank_id);
alter table public.rice_tank_adjustments enable row level security;
drop policy if exists rice_tank_adjustments_read on public.rice_tank_adjustments;
create policy rice_tank_adjustments_read on public.rice_tank_adjustments for select to authenticated using (public.can_view_production());
drop trigger if exists audit_rice_tank_adjustments on public.rice_tank_adjustments;
create trigger audit_rice_tank_adjustments after insert on public.rice_tank_adjustments for each row execute function public.audit_trigger();

create or replace function public.rice_tank_balance_kg(p_tank uuid)
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce((select sum(qty_kg) from public.rice_tank_fills where tank_id = p_tank and cancelled_at is null), 0)
       + coalesce((select sum(qty_kg) from public.rice_tank_adjustments where tank_id = p_tank), 0)
       - coalesce((select sum(qty_kg) from public.rice_packings where tank_id = p_tank and cancelled_at is null), 0);
$$;

-- Internal: an empty tank moves to the next length; what is left of the last kg is cleared.
create or replace function public.rice_tank_switch(p_tank uuid, p_variety uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.rice_tanks;
  v_left numeric;
begin
  select * into t from public.rice_tanks where id = p_tank for update;
  if t.variety_id is not distinct from p_variety then return; end if;
  v_left := public.rice_tank_balance_kg(p_tank);
  if v_left >= 1 then raise exception 'TANK_NOT_EMPTY: % still holds % kg.', t.name, v_left; end if;
  if v_left <> 0 then insert into public.rice_tank_adjustments (tank_id, variety_id, kind, qty_kg) values (p_tank, t.variety_id, 'residue', -v_left); end if;
  update public.rice_tanks set variety_id = p_variety where id = p_tank;
end;
$$;

-- The tank's real quantity (0 = it is empty). Up to 1 q off by the mill operator; more by the production manager.
create or replace function public.set_rice_tank_count(p_tank uuid, p_actual_kg numeric, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.rice_tanks;
  v_diff numeric;
begin
  perform public.require_stage_role('output');
  if p_actual_kg is null or p_actual_kg < 0 then raise exception 'Enter the quantity in the tank, or 0 when it is empty.'; end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'A reason is required.'; end if;
  select * into t from public.rice_tanks where id = p_tank for update;
  if not found then raise exception 'Tank not found'; end if;
  if t.variety_id is null then raise exception '% has never held rice. Put rice in it first.', t.name; end if;
  v_diff := round(p_actual_kg - public.rice_tank_balance_kg(p_tank), 2);
  if v_diff = 0 then return; end if;
  if abs(v_diff) > 100 and not public.has_role('admin', 'production_manager') then
    raise exception 'The difference is % kg. More than 1 quintal is corrected by the production manager.', abs(v_diff);
  end if;
  insert into public.rice_tank_adjustments (tank_id, variety_id, kind, qty_kg, note) values (p_tank, t.variety_id, 'count', v_diff, btrim(p_reason));
end;
$$;

create or replace function public.save_rice_tank(p_id uuid, p_name text, p_capacity_kg numeric, p_variety uuid, p_grade uuid, p_active boolean default true)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  t public.rice_tanks;
  v_id uuid;
begin
  perform public.require_role('admin', 'production_manager');
  if nullif(btrim(p_name), '') is null then raise exception 'Name the tank, e.g. Rice Tank 1.'; end if;
  if p_id is null then
    insert into public.rice_tanks (plant_id, name, capacity_kg, variety_id, grade_id)
    values (coalesce((select plant_id from public.profiles where id = auth.uid()), (select id from public.plants order by created_at limit 1)),
            btrim(p_name), p_capacity_kg, p_variety, p_grade)
    returning id into v_id;
    return v_id;
  end if;
  select * into t from public.rice_tanks where id = p_id for update;
  if not found then raise exception 'Tank not found'; end if;
  if (t.variety_id is distinct from p_variety or t.grade_id is distinct from p_grade or not p_active) and public.rice_tank_balance_kg(p_id) >= 1 then
    raise exception 'TANK_NOT_EMPTY: % still holds % kg. Pack it empty before giving it to another length or grade.', t.name, public.rice_tank_balance_kg(p_id);
  end if;
  update public.rice_tanks set name = btrim(p_name), capacity_kg = p_capacity_kg, variety_id = p_variety, grade_id = p_grade, active = p_active where id = p_id;
  return p_id;
end;
$$;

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
  if o.variety_id is null then raise exception 'RICE_LENGTH: % has no rice length. Record it again with its length.', o.batch_no; end if;
  -- One length at a time: an empty tank takes the next length, a tank with rice in it does not.
  if o.variety_id is distinct from t.variety_id and public.rice_tank_balance_kg(t.id) >= 1 then
    raise exception 'TANK_VARIETY: % still holds % kg of %. Pack it empty before putting % in it.', t.name, public.rice_tank_balance_kg(t.id),
      (select name from public.varieties where id = t.variety_id), (select name from public.varieties where id = o.variety_id);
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
  perform public.rice_tank_switch(t.id, o.variety_id);
  insert into public.rice_tank_fills (tank_id, output_id, variety_id, qty_kg, request_id) values (t.id, o.id, o.variety_id, v_qty, p_request) returning id into v_id;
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
  if t.variety_id is null then raise exception 'TANK_SHORT: % is empty.', t.name; end if;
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
declare
  p public.rice_packings;
  t public.rice_tanks;
begin
  perform public.require_role('admin', 'production_manager');
  if nullif(btrim(p_reason), '') is null then raise exception 'A reason is required.'; end if;
  select * into p from public.rice_packings where id = p_id and cancelled_at is null for update;
  if not found then raise exception 'Packing not found or already cancelled.'; end if;
  select * into t from public.rice_tanks where id = p.tank_id for update;
  if t.variety_id is distinct from p.variety_id then
    if public.rice_tank_balance_kg(t.id) >= 1 then
      raise exception 'TANK_VARIETY: % now holds %, so % cannot go back into it.', t.name, (select name from public.varieties where id = t.variety_id), p.packing_no;
    end if;
    perform public.rice_tank_switch(t.id, p.variety_id);
  end if;
  update public.rice_packings set cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = btrim(p_reason) where id = p_id;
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
  if f.variety_id is distinct from (select variety_id from public.rice_tanks where id = f.tank_id) or public.rice_tank_balance_kg(f.tank_id) < f.qty_kg then raise exception 'This rice is already packed. Cancel the packing first.'; end if;
  update public.rice_tank_fills set cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = btrim(p_reason)
   where id = p_id and cancelled_at is null;
end;
$$;

create or replace function public.rice_tank_status()
returns table (tank_id uuid, name text, capacity_kg numeric, variety_id uuid, variety text, rice_length text, grade_id uuid, grade text, active boolean, balance_kg numeric)
language sql stable security definer set search_path = public as $$
  select t.id, t.name, t.capacity_kg, t.variety_id, v.name, v.rice_length, t.grade_id, g.name, t.active, public.rice_tank_balance_kg(t.id)
  from public.rice_tanks t left join public.varieties v on v.id = t.variety_id left join public.rice_grades g on g.id = t.grade_id
  where public.can_view_production()
  order by t.active desc, t.name;
$$;

-- Paddy is counted under the length made from it; standard = that length's %.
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
    select b.id, b.input_kg, coalesce(public.grader_variety_at(b.equipment_id, b.ended_at), b.variety_id) as gvid from public.production_batches b
    where b.stage = 'milling' and b.status in ('completed', 'consumed') and b.ended_at >= v_from and b.ended_at < v_to
  ), out as (
    select m.id as mill_id, o.variety_id as vid, sum(i.qty_kg) filter (where g.kind = 'rice') as rice, sum(i.qty_kg) filter (where g.kind <> 'rice') as other
    from mill m join public.batch_inputs i on i.parent_id = m.id
    join public.production_batches o on o.id = i.child_id and o.stage = 'output' and o.status <> 'cancelled'
    join public.rice_grades g on g.id = o.grade_id
    group by m.id, o.variety_id
  ), tot as (
    select mill_id, sum(rice) as rice from out group by mill_id
  ), paddy as (
    -- A batch that made two lengths: its paddy is shared by the rice each length gave.
    select x.vid, sum(x.kg) as kg from (
      select out.vid, m.input_kg * out.rice / tot.rice as kg from mill m join tot on tot.mill_id = m.id and tot.rice > 0 join out on out.mill_id = m.id and out.rice > 0
      union all
      select m.gvid, m.input_kg from mill m where not exists (select 1 from tot where tot.mill_id = m.id and tot.rice > 0)
    ) x group by x.vid
  ), made as (
    select out.vid, sum(out.rice) as rice, sum(out.other) as other from out group by out.vid
  ), pack as (
    select p.variety_id as vid, sum(p.qty_kg) as kg from public.rice_packings p
    where p.is_rice and p.cancelled_at is null and p.packed_at >= v_from and p.packed_at < v_to group by p.variety_id
  ), tank as (
    select t.variety_id as vid, sum(public.rice_tank_balance_kg(t.id)) as kg
    from public.rice_tanks t left join public.rice_grades g on g.id = t.grade_id
    where coalesce(g.kind, 'rice') = 'rice' and t.variety_id is not null group by t.variety_id
  )
  select v.id, coalesce(v.name, 'Mixed varieties'), v.rice_length,
         coalesce((select sum(s.std_pct) from public.variety_output_standards s join public.rice_grades g on g.id = s.grade_id and g.kind = 'rice' and g.active
                   where s.variety_id = v.id), v.est_yield_pct),
         round(coalesce(paddy.kg, 0), 2), coalesce(made.rice, 0), coalesce(made.other, 0), coalesce(pack.kg, 0), coalesce(tank.kg, 0)
  from (select vid from paddy union select vid from made union select vid from pack union select vid from tank where kg >= 1) k
  left join public.varieties v on v.id = k.vid
  left join paddy on paddy.vid is not distinct from k.vid
  left join made on made.vid is not distinct from k.vid
  left join pack on pack.vid = k.vid
  left join tank on tank.vid = k.vid
  order by v.name nulls last;
end;
$$;

do $$
declare f text;
begin
  foreach f in array array['set_grader(uuid, uuid)', 'grader_variety_at(uuid, timestamptz)', 'variety_rice_pct(uuid)', 'set_rice_tank_count(uuid, numeric, text)',
    'record_production_output(uuid, uuid, numeric, timestamptz, uuid, text, text, uuid)'] loop
    execute 'revoke execute on function public.' || f || ' from public, anon';
    execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
end $$;
revoke execute on function public.rice_tank_switch(uuid, uuid) from public, anon, authenticated;

-- ==== 20261226000054_opening_stock_slip_format.sql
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

-- ==== 20261226000055_qc_before_sauda.sql
-- QC does not wait for the sauda; the accountant corrects a wrong one (client, 26 Dec 2026).
--
--  * A truck reaches QC as soon as it is weighed, with or without a PO / SO.
--  * The QC entry is kept as submitted until the sauda is assigned and approved. Only then is it posted
--    (stock, purchase slip). A purchase entry posts by itself at that moment.
--  * There is no "send back" any more: at approval the accountant puts the right PO / SO on the truck.
--
-- Setting qc_waits_for_sauda (0 = off, the default; 1 = QC starts only after the approval, as before).

insert into public.calc_settings (key, value, description) values
  ('qc_waits_for_sauda', 0, 'QC: 0 = a truck reaches QC as soon as it is weighed, the sauda and its approval can follow; 1 = QC starts only after the sauda is approved')
on conflict (key) do nothing;

create or replace function public.qc_inbound_needs_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  if new.amends_id is not null then return new; end if;
  if public.calc_setting('qc_waits_for_sauda', 0) = 0 then return new; end if;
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
  if public.calc_setting('qc_waits_for_sauda', 0) = 0 then return new; end if;
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if public.sauda_cleared(t.sauda_approved_at) then return new; end if;
  if t.so_line_id is null then
    raise exception 'RST % has no sales order yet. Assign it first (Weighbridge -> Assign sauda); then QC can start.', t.rst using errcode = 'P0001';
  end if;
  raise exception 'The sales order of RST % is waiting for the accountant''s approval; then QC can start.', t.rst using errcode = 'P0001';
end;
$$;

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
    and (public.calc_setting('qc_waits_for_sauda', 0) = 0 or (t.po_line_id is not null and public.sauda_cleared(t.sauda_approved_at)) or qi.id is not null or public.calc_setting('qc_needs_sauda', 1) = 0)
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
    and (public.calc_setting('qc_waits_for_sauda', 0) = 0 or qo.id is not null or public.sauda_cleared(t.sauda_approved_at))
    and (q.k = ''
         or t.rst::text = q.k
         or t.vehicle_key like '%' || q.k || '%'
         or (t.status in ('awaiting_qc', 'qc_in_progress')
             and exists (select 1 from public.sales_orders so where so.status = 'open' and (upper(so.so_no) = q.k or upper(so.so_no) = 'SO-' || q.k))))
  order by (t.status in ('awaiting_qc', 'qc_in_progress')) desc, t.weighed_at desc
  limit 30;
$$;

-- ---------------------------------------------------------------------------
-- The QC entry follows the truck's sauda
-- ---------------------------------------------------------------------------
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
     and auth.uid() is not null and not public.has_role('admin', 'management', 'accountant') then
    raise exception 'The sauda of RST % is already approved. Only the accountant can change it (Accounts -> Sauda approval).', old.rst using errcode = 'P0001';
  end if;
  -- QC already running: an administrator's change stands without a second approval.
  if old.status <> 'awaiting_qc' and old.sauda_approved_at is not null then return new; end if;
  new.sauda_approved_at := null;
  new.sauda_approved_by := null;
  if new.po_line_id is not null or new.so_line_id is not null then new.sauda_return_note := null; end if;
  return new;
end;
$$;

create or replace function public.set_ticket_saudas(p_ticket uuid, p_party uuid, p_broker uuid, p_po_lines uuid[])
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  v_lines uuid[] := case when p_po_lines is null or cardinality(p_po_lines) = 0 then null else p_po_lines end;
  v_party uuid := p_party;
  v_po_party uuid;
  v_variety uuid;
  r record;
begin
  perform public.require_role('weighbridge_operator', 'admin', 'management', 'accountant');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status in ('posted', 'cancelled', 'duplicate') then
    raise exception 'Ticket % is %; the party cannot be changed here.', t.pid, t.status;
  end if;

  -- PO lines on a sales ticket: it was a purchase after all.
  if v_lines is not null and t.direction = 'outbound' then
    if exists (select 1 from public.qc_outbound where ticket_id = p_ticket and status in ('draft', 'submitted', 'posted')) then
      raise exception 'Sales QC has already started on RST %. Cancel that sales entry first, then make it a purchase.', t.rst;
    end if;
    perform set_config('app.via_rpc', 'on', true);
    perform set_config('app.reason', 'Made a purchase truck at Assign sauda', true);
    update public.weighbridge_tickets
       set direction = 'inbound',
           -- A purchase lorry is weighed loaded first: a lone first weight is its gross.
           gross_kg = case when t.gross_kg is null then t.tare_kg else t.gross_kg end,
           tare_kg = case when t.gross_kg is null then null else t.tare_kg end,
           so_line_id = null
     where id = p_ticket;
    select * into t from public.weighbridge_tickets where id = p_ticket;
  end if;

  if v_lines is not null then
    if cardinality(v_lines) > 5 then raise exception 'Pick at most 5 POs for one truck.'; end if;
    if (select count(distinct x) from unnest(v_lines) x) <> cardinality(v_lines) then
      raise exception 'The same PO is picked twice.';
    end if;
    for r in
      select i, pl.variety_id, po.po_no, po.status, po.supplier_id
      from unnest(v_lines) with ordinality u(line_id, i)
      left join public.po_lines pl on pl.id = u.line_id
      left join public.purchase_orders po on po.id = pl.po_id
      order by i
    loop
      if r.po_no is null then raise exception 'That purchase order line was not found.'; end if;
      if r.status <> 'open' then raise exception 'Purchase order % is %, not open.', r.po_no, r.status; end if;
      if v_variety is null then v_variety := r.variety_id;
      elsif r.variety_id <> v_variety then raise exception 'Purchase order % is for another variety; all POs on one truck must be the same variety.', r.po_no;
      end if;
      if r.supplier_id is not null then
        if p_party is not null and r.supplier_id <> p_party then raise exception 'Purchase order % belongs to another party.', r.po_no; end if;
        if v_po_party is not null and r.supplier_id <> v_po_party then
          raise exception 'Purchase order % belongs to another party than the first PO; one truck is one party.', r.po_no;
        end if;
        v_po_party := r.supplier_id;
      end if;
    end loop;
    v_party := coalesce(p_party, v_po_party);
  end if;

  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Party / broker / sauda set at the weighbridge', true);
  update public.weighbridge_tickets
     set party_id = v_party, broker_id = p_broker, po_line_id = v_lines[1], po_line_ids = v_lines
   where id = p_ticket;
  -- A QC entry on this truck that is not posted yet follows the ticket.
  update public.qc_inbound
     set supplier_id = v_party, broker_id = p_broker
   where ticket_id = p_ticket and status in ('draft', 'submitted');
  -- Its line follows the first PO when it was on the ticket's earlier PO.
  update public.qc_inbound_lines l
     set po_line_id = case when l.variety_id = v_variety then v_lines[1] end
    from public.qc_inbound q
   where q.id = l.qc_id and q.ticket_id = p_ticket and q.status in ('draft', 'submitted')
     and v_lines is not null and t.direction = 'inbound'
     and (l.po_line_id is null or l.po_line_id = t.po_line_id);
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

create or replace function public.set_ticket_sale(p_ticket uuid, p_so_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  s record;
begin
  perform public.require_role('weighbridge_operator', 'admin', 'management', 'accountant');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status not in ('awaiting_qc', 'qc_in_progress', 'submitted') then
    raise exception 'Ticket % is %; it cannot be put on a sales order here.', t.pid, t.status;
  end if;

  select sl.id, sl.variety_id, so.so_no, so.status, so.customer_id, so.broker_id into s
  from public.so_lines sl join public.sales_orders so on so.id = sl.so_id
  where sl.id = p_so_line;
  if s.id is null then raise exception 'That sales order line was not found.'; end if;
  if s.status <> 'open' then raise exception 'Sales order % is %, not open.', s.so_no, s.status; end if;

  if t.direction = 'inbound' then
    if exists (select 1 from public.qc_inbound where ticket_id = p_ticket and status in ('draft', 'submitted', 'posted')) then
      raise exception 'Purchase QC has already started on RST %. Cancel that QC entry first, then make it a sale.', t.rst;
    end if;
  end if;

  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Made a sales truck at Assign sauda (' || s.so_no || ')', true);
  update public.weighbridge_tickets
     set direction = 'outbound',
         -- A sales lorry is weighed empty first: a lone first weight is its tare.
         tare_kg = case when t.direction = 'inbound' and t.tare_kg is null then t.gross_kg else t.tare_kg end,
         gross_kg = case when t.direction = 'inbound' and t.tare_kg is null then null else t.gross_kg end,
         so_line_id = p_so_line,
         po_line_id = null,
         po_line_ids = null,
         party_id = s.customer_id,
         broker_id = s.broker_id
   where id = p_ticket;
  -- A sales QC draft on this truck follows the SO when it had none or the earlier one.
  update public.qc_outbound_lines l
     set so_line_id = case when l.variety_id = s.variety_id then p_so_line end
    from public.qc_outbound q
   where q.id = l.qc_id and q.ticket_id = p_ticket and q.status in ('draft', 'submitted')
     and (l.so_line_id is null or l.so_line_id = t.so_line_id);
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

create or replace function public.weighbridge_open_saudas(p_direction text default 'inbound')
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
    and public.has_role('admin', 'management', 'weighbridge_operator', 'commercial', 'qc_head', 'qc_unloading', 'accountant')
  union all
  select l.id, so.so_no, so.customer_id, pa.name, so.broker_id, br.name, l.variety_id, v.name,
         l.ordered_kg,
         l.ordered_kg - coalesce((select sum(ol.qty_kg) from public.qc_outbound_lines ol join public.qc_outbound q on q.id = ol.qc_id
                                  where ol.so_line_id = l.id and q.status = 'posted'), 0),
         so.order_date, null::text, null::integer, null::integer
  from public.sales_orders so
  join public.so_lines l on l.so_id = so.id
  join public.varieties v on v.id = l.variety_id
  left join public.parties pa on pa.id = so.customer_id
  left join public.brokers br on br.id = so.broker_id
  where p_direction = 'outbound' and so.status = 'open'
    and public.has_role('admin', 'management', 'weighbridge_operator', 'commercial', 'qc_head', 'qc_unloading', 'accountant')
  order by 11 desc, 2, 7;
$$;

-- Submitting: lines without a sauda take the truck's, when the variety is the same.
create or replace function public.qc_inbound_link_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  v_variety uuid;
begin
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if t.po_line_id is null then return new; end if;
  select variety_id into v_variety from public.po_lines where id = t.po_line_id;
  update public.qc_inbound_lines set po_line_id = t.po_line_id
   where qc_id = new.id and variety_id = v_variety and not (coalesce(po_line_id = any (coalesce(t.po_line_ids, array[t.po_line_id])), false));
  if new.amends_id is null and t.sauda_approved_at is not null and public.calc_setting('qc_needs_sauda', 1) <> 0
     and not exists (select 1 from public.qc_inbound_lines where qc_id = new.id and variety_id = v_variety) then
    raise exception 'The sauda of RST % is for %. Check the variety.', t.rst, (select name from public.varieties where id = v_variety);
  end if;
  new.supplier_id := coalesce(new.supplier_id, t.party_id);
  new.broker_id := coalesce(new.broker_id, t.broker_id);
  return new;
end;
$$;
drop trigger if exists qc_inbound_link_sauda on public.qc_inbound;
create trigger qc_inbound_link_sauda before update of status on public.qc_inbound
  for each row when (new.status = 'submitted' and old.status = 'draft') execute function public.qc_inbound_link_sauda();

-- A sales lorry without an SO on which the QC man picked one: it goes to the accountant like any other.
create or replace function public.qc_outbound_link_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  s record;
begin
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if t.so_line_id is null then
    select sl.id, so.customer_id, so.broker_id into s
    from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id join public.sales_orders so on so.id = sl.so_id
    where l.qc_id = new.id order by l.line_no limit 1;
    if s.id is not null then
      update public.weighbridge_tickets set so_line_id = s.id, party_id = s.customer_id, broker_id = s.broker_id where id = t.id;
    end if;
  else
    update public.qc_outbound_lines set so_line_id = t.so_line_id
     where qc_id = new.id and so_line_id is null and variety_id = (select variety_id from public.so_lines where id = t.so_line_id);
  end if;
  return new;
end;
$$;
drop trigger if exists qc_outbound_link_sauda on public.qc_outbound;
create trigger qc_outbound_link_sauda before update of status on public.qc_outbound
  for each row when (new.status = 'submitted' and old.status = 'draft') execute function public.qc_outbound_link_sauda();

create or replace function public.submit_qc_outbound(p_id uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  q public.qc_outbound;
  v_lines integer;
  v_bad integer;
begin
  perform public.require_role('qc_loading', 'qc_head', 'admin');
  select * into q from public.qc_outbound where id = p_id for update;
  if not found then raise exception 'QC record not found'; end if;
  if q.status <> 'draft' then raise exception 'Only drafts can be submitted (current: %)', q.status; end if;
  if public.has_role('qc_loading') and q.qc_user <> auth.uid() then
    raise exception 'This QC record is assigned to another operator';
  end if;
  if q.location_id is null then raise exception 'Loading location is required'; end if;
  if coalesce(btrim(q.driver_phone), '') = '' then raise exception 'Driver phone number is required'; end if;

  select count(*) into v_lines from public.qc_outbound_lines where qc_id = p_id;
  if v_lines = 0 then raise exception 'Add at least one variety line'; end if;

  select count(*) into v_bad from public.qc_outbound_lines where qc_id = p_id and so_line_id is null;
  if v_bad > 0 and (select public.sauda_cleared(sauda_approved_at) from public.weighbridge_tickets where id = q.ticket_id) then raise exception 'Every variety line must be linked to a sales order line'; end if;

  select count(*) into v_bad
  from public.qc_outbound_lines ol
  join public.so_lines sl on sl.id = ol.so_line_id
  join public.sales_orders so on so.id = sl.so_id
  where ol.qc_id = p_id and (sl.variety_id <> ol.variety_id or so.status <> 'open');
  if v_bad > 0 then raise exception 'A linked SO line does not match the variety or the SO is not open'; end if;

  perform set_config('app.via_rpc', 'on', true);
  update public.qc_outbound set status = 'submitted', submitted_at = now() where id = p_id;
  perform public.set_ticket_status(q.ticket_id, 'submitted');
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Posting waits for the approval
-- ---------------------------------------------------------------------------
create or replace function public.qc_post_needs_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  if new.amends_id is not null then return new; end if;
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if tg_table_name = 'qc_inbound' then
    if public.calc_setting('qc_needs_sauda', 1) = 0 then return new; end if;
    if t.po_line_id is null then raise exception 'RST % has no sauda yet. The entry posts once the sauda is assigned and approved.', t.rst using errcode = 'P0001'; end if;
  elsif public.calc_setting('sauda_needs_approval', 1) <> 0
        and exists (select 1 from public.qc_outbound_lines where qc_id = new.id and so_line_id is null) then
    raise exception 'RST % has no sales order on every line yet. Assign it first (Weighbridge -> Assign sauda).', t.rst using errcode = 'P0001';
  end if;
  if not public.sauda_cleared(t.sauda_approved_at) then
    raise exception 'The sauda of RST % is waiting for the accountant''s approval; the entry can be posted after it.', t.rst using errcode = 'P0001';
  end if;
  return new;
end;
$$;
drop trigger if exists qc_inbound_post_needs_sauda on public.qc_inbound;
create trigger qc_inbound_post_needs_sauda before update of status on public.qc_inbound
  for each row when (new.status = 'posted' and old.status = 'submitted') execute function public.qc_post_needs_sauda();
drop trigger if exists qc_outbound_post_needs_sauda on public.qc_outbound;
create trigger qc_outbound_post_needs_sauda before update of status on public.qc_outbound
  for each row when (new.status = 'posted' and old.status = 'submitted') execute function public.qc_post_needs_sauda();

-- The approval (or the second weight), whichever comes last, posts a submitted purchase entry.
drop trigger if exists ticket_inbound_auto_post on public.weighbridge_tickets;
create constraint trigger ticket_inbound_auto_post after update of net_kg, gross_kg, tare_kg, sauda_approved_at on public.weighbridge_tickets
  deferrable initially deferred
  for each row when (new.net_kg is not null and (old.net_kg is null or (old.sauda_approved_at is null and new.sauda_approved_at is not null)))
  execute function public.qc_inbound_auto_post_trigger();

-- ---------------------------------------------------------------------------
-- The accountant: approve, or put the right sauda on
-- ---------------------------------------------------------------------------
drop function if exists public.return_ticket_sauda(uuid, text);

create or replace function public.approve_ticket_sauda(p_ticket uuid, p_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  v_qc text;
  v_sauda text;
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
  -- QC may already be in: what it recorded has to be what the sauda is for.
  select string_agg(distinct v.name, ', ') into v_qc from (
    select l.variety_id from public.qc_inbound q join public.qc_inbound_lines l on l.qc_id = q.id where q.ticket_id = t.id and q.status = 'submitted' and t.direction = 'inbound'
    union all
    select l.variety_id from public.qc_outbound q join public.qc_outbound_lines l on l.qc_id = q.id where q.ticket_id = t.id and q.status = 'submitted' and t.direction = 'outbound'
  ) x join public.varieties v on v.id = x.variety_id;
  select v.name into v_sauda from public.varieties v
   where v.id = coalesce((select variety_id from public.po_lines where id = t.po_line_id), (select variety_id from public.so_lines where id = t.so_line_id));
  if v_qc is not null and not (v_sauda = any (string_to_array(v_qc, ', '))) then
    raise exception 'QC recorded % on RST %, but this sauda is for %. Choose the right sauda, or ask the QC head to return the entry.', v_qc, t.rst, v_sauda;
  end if;
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Sauda approved', true);
  update public.weighbridge_tickets set sauda_approved_at = now(), sauda_approved_by = auth.uid(), sauda_return_note = null where id = p_ticket;
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

create or replace function public.change_ticket_sauda(p_ticket uuid, p_kind text, p_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  o record;
  v_old_party uuid;
  v_old_broker uuid;
begin
  perform public.require_role('accountant', 'admin', 'management');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status not in ('awaiting_qc', 'qc_in_progress', 'submitted') then raise exception 'RST % is already %; the sauda cannot be changed here.', t.rst, t.status; end if;
  -- The approval comes off first; the new sauda is approved below.
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Sauda corrected by the accountant', true);
  update public.weighbridge_tickets set sauda_approved_at = null, sauda_approved_by = null where id = p_ticket;
  perform set_config('app.via_rpc', 'off', true);
  if p_kind = 'so' then
    perform public.set_ticket_sale(p_ticket, p_line);
    perform set_config('app.via_rpc', 'on', true);
    update public.qc_outbound_lines l set so_line_id = p_line
      from public.qc_outbound q, public.so_lines sl
     where q.id = l.qc_id and q.ticket_id = p_ticket and q.status in ('draft', 'submitted') and sl.id = p_line and sl.variety_id = l.variety_id
       and (select count(*) from public.qc_outbound_lines x where x.qc_id = q.id) = 1;
    perform set_config('app.via_rpc', 'off', true);
  else
    select po.supplier_id, po.broker_id into o from public.po_lines pl join public.purchase_orders po on po.id = pl.po_id where pl.id = p_line;
    if not found then raise exception 'That purchase order line was not found.'; end if;
    -- Party and broker come from the new PO; what the operator typed stays only when no PO gave it.
    select po.supplier_id, po.broker_id into v_old_party, v_old_broker from public.po_lines pl join public.purchase_orders po on po.id = pl.po_id where pl.id = t.po_line_id;
    perform public.set_ticket_saudas(p_ticket,
      coalesce(o.supplier_id, case when v_old_party is null then t.party_id end),
      coalesce(o.broker_id, case when v_old_broker is null then t.broker_id end), array[p_line]);
  end if;
  perform public.approve_ticket_sauda(p_ticket, p_line);
end;
$$;

drop function if exists public.sauda_approvals(boolean);
create or replace function public.sauda_approvals(p_done boolean default false)
returns table (ticket_id uuid, rst integer, vehicle_no text, vehicle_type text, direction text, gross_kg numeric, tare_kg numeric, net_kg numeric,
               weighed_at timestamptz, line_id uuid, order_no text, more_orders integer, party text, broker text, variety text,
               rate_per_qtl numeric, remaining_kg numeric, approved_at timestamptz, approved_by text, ticket_status text, qc_variety text)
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
         t.sauda_approved_at, pr.full_name, t.status::text,
         (select string_agg(distinct qv.name, ', ') from (
            select l.variety_id from public.qc_inbound q join public.qc_inbound_lines l on l.qc_id = q.id where q.ticket_id = t.id and q.status in ('draft', 'submitted', 'posted')
            union all
            select l.variety_id from public.qc_outbound q join public.qc_outbound_lines l on l.qc_id = q.id where q.ticket_id = t.id and q.status in ('draft', 'submitted', 'posted')
          ) x join public.varieties qv on qv.id = x.variety_id)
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

do $$
declare f text;
begin
  foreach f in array array['change_ticket_sauda(uuid, text, uuid)', 'sauda_approvals(boolean)'] loop
    execute 'revoke execute on function public.' || f || ' from public, anon';
    execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
end $$;

-- ==== 20261226000056_variety_categories.sql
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

notify pgrst, 'reload schema';

commit;
