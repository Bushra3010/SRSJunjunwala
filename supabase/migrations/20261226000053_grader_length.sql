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
