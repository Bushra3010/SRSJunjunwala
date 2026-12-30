-- Migrations 20261230000058 and 59: notifications and tasks in the software, editing an open PO, moving a truck to another PO.
-- Needs apply_2026-12-27.sql first. Run once in the Supabase SQL Editor.
begin;

-- Notifications and tasks inside the software, in place of WhatsApp messages to the staff (client, 30 Dec 2026).
--
--  * tasks: work given to one person by name. That person sees it; whoever gave it is told when it is done.
--  * my_inbox(): the signed-in user's tasks, and what is waiting in the ERP for their role
--    (worked out from the live records, so it goes away by itself once the work is done).
--    Administrators and management also see what waits with the team (mine = false).

create table if not exists public.tasks (
  id uuid primary key default gen_random_uuid(),
  title text not null check (btrim(title) <> '' and length(title) <= 200),
  note text check (length(note) <= 1000),
  due_on date,
  assigned_to uuid not null references public.profiles (id),
  created_by uuid not null default auth.uid() references public.profiles (id),
  created_at timestamptz not null default now(),
  seen_at timestamptz,
  done_at timestamptz,
  done_by uuid references public.profiles (id),
  done_note text check (length(done_note) <= 1000),
  done_seen_at timestamptz,
  cancelled_at timestamptz
);
create index if not exists tasks_open_idx on public.tasks (assigned_to) where done_at is null and cancelled_at is null;
create index if not exists tasks_given_idx on public.tasks (created_by, done_at);
alter table public.tasks enable row level security;
-- Read only; every change goes through the functions below.
drop policy if exists tasks_read on public.tasks;
create policy tasks_read on public.tasks for select to authenticated
  using (public.is_active_user() and (assigned_to = auth.uid() or created_by = auth.uid() or public.has_role('admin', 'management')));
drop trigger if exists audit_tasks on public.tasks;
create trigger audit_tasks after insert or update on public.tasks for each row execute function public.audit_trigger();

create or replace function public.can_give_tasks()
returns boolean language sql stable security definer set search_path = public as $$
  select public.has_role('admin', 'management', 'qc_head', 'production_manager');
$$;

-- Whom a task can be given to. Staff cannot read each other's profiles, so names only.
create or replace function public.task_people()
returns table (id uuid, name text, role text) language sql stable security definer set search_path = public as $$
  select p.id, coalesce(nullif(btrim(p.full_name), ''), p.email), p.role::text
  from public.profiles p
  where public.can_give_tasks() and p.active and p.role is not null
  order by 2;
$$;

create or replace function public.give_task(p_to uuid, p_title text, p_note text default null, p_due date default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  if not public.can_give_tasks() then
    raise exception 'PERMISSION_DENIED: your role is not allowed to give tasks' using errcode = '42501';
  end if;
  if nullif(btrim(p_title), '') is null then raise exception 'Write the task.'; end if;
  if not exists (select 1 from public.profiles where id = p_to and active and role is not null) then raise exception 'Choose the person.'; end if;
  insert into public.tasks (title, note, due_on, assigned_to, created_by)
  values (btrim(p_title), nullif(btrim(p_note), ''), p_due, p_to, auth.uid()) returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.finish_task(p_id uuid, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.tasks;
begin
  select * into t from public.tasks where id = p_id for update;
  if not found or not public.is_active_user() or not (t.assigned_to = auth.uid() or t.created_by = auth.uid() or public.has_role('admin')) then
    raise exception 'Task not found';
  end if;
  if t.cancelled_at is not null then raise exception 'This task was cancelled.'; end if;
  if t.done_at is not null then return; end if;
  update public.tasks
     set done_at = now(), done_by = auth.uid(), done_note = nullif(btrim(p_note), ''),
         -- Nobody has to be told of what they closed themselves.
         done_seen_at = case when t.created_by = auth.uid() then now() end
   where id = p_id;
end;
$$;

create or replace function public.cancel_task(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.tasks;
begin
  select * into t from public.tasks where id = p_id for update;
  if not found or not public.is_active_user() or not (t.created_by = auth.uid() or public.has_role('admin')) then raise exception 'Task not found'; end if;
  if t.done_at is not null then raise exception 'This task is already done.'; end if;
  update public.tasks set cancelled_at = coalesce(cancelled_at, now()) where id = p_id;
end;
$$;

create or replace function public.tasks_seen()
returns void language sql security definer set search_path = public as $$
  update public.tasks set seen_at = now() where assigned_to = auth.uid() and seen_at is null;
  update public.tasks set done_seen_at = now() where created_by = auth.uid() and done_at is not null and done_seen_at is null;
$$;

create or replace function public.my_inbox()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_boss boolean := public.has_role('admin', 'management');
  v_free boolean := public.calc_setting('qc_waits_for_sauda', 1) = 0;
  v_work jsonb;
begin
  if not public.is_active_user() then return null; end if;

  with t as (
    select w.direction::text as direction, w.status::text as status, w.weighed_at, w.gross_kg, w.tare_kg,
           coalesce(w.po_line_id, w.so_line_id) is not null as has_line, public.sauda_cleared(w.sauda_approved_at) as cleared, w.sauda_approved_at
    from public.weighbridge_tickets w
    where w.status in ('awaiting_qc', 'qc_in_progress', 'submitted', 'exception', 'duplicate')
  ), live as (select * from t where status in ('awaiting_qc', 'qc_in_progress', 'submitted')),
  items (key, mine, n, oldest) as (
    select 'second_weight', public.has_role('weighbridge_operator'), count(*), min(weighed_at) from live where gross_kg is null or tare_kg is null
    union all
    select 'assign_sauda', public.has_role('weighbridge_operator'), count(*), min(weighed_at) from live where not has_line
    union all
    select 'exceptions', public.has_role('qc_head'), count(*), min(weighed_at) from t where status in ('exception', 'duplicate')
    union all
    select 'purchase_qc', public.has_role('qc_unloading'), count(*), min(weighed_at) from live
     where direction = 'inbound' and status <> 'submitted' and (v_free or (has_line and cleared))
    union all
    select 'sales_qc', public.has_role('qc_loading'), count(*), min(weighed_at) from live
     where direction = 'outbound' and status <> 'submitted' and (v_free or (has_line and cleared))
    union all
    select 'sauda_approval', public.has_role('accountant'), count(*), min(weighed_at) from live
     where has_line and sauda_approved_at is null and public.calc_setting('sauda_needs_approval', 1) <> 0
    union all
    select 'qc_review', public.has_role('qc_head'), count(*), min(weighed_at) from live
     where status = 'submitted' and gross_kg is not null and tare_kg is not null and has_line and cleared
    union all
    select 'slips_draft', public.has_role('accountant'), count(*), min(created_at) from public.purchase_slips where status = 'draft'
    union all
    select 'slips_pay', public.has_role('accountant'), count(*), min(finalized_at) from public.purchase_slips where status = 'final'
    union all
    select 'transport_overdue', public.has_role('commercial'), count(*), min(expected_on)::timestamptz from public.transport_trips
     where not unloaded and not cancelled and expected_on < (now() at time zone 'Asia/Kolkata')::date
    union all
    select 'faults', public.has_role('production_manager', 'foreman'), count(*), min(started_at) from public.production_faults where ended_at is null
    union all
    select 'outputs', public.has_role('production_manager'), count(*), min(created_at) from public.production_batches
     where stage = 'output' and output_qty_status = 'entered' and status <> 'cancelled'
    union all
    select 'labour_confirm', public.has_role('labour_supervisor'), count(*), min(work_date)::timestamptz from public.labour_entries where status = 'pending'
    union all
    select 'labour_approve', v_boss, count(*), min(work_date)::timestamptz from public.labour_entries where status = 'confirmed'
  )
  select coalesce(jsonb_agg(jsonb_build_object('key', key, 'mine', mine, 'count', n, 'oldest', oldest)), '[]') into v_work
  from items where n > 0 and (mine or v_boss);

  return jsonb_build_object(
    'can_give', public.can_give_tasks(),
    'work', v_work,
    'tasks', (select coalesce(jsonb_agg(jsonb_build_object('id', k.id, 'title', k.title, 'note', k.note, 'due_on', k.due_on, 'created_at', k.created_at,
                       'by', coalesce(nullif(btrim(g.full_name), ''), g.email), 'new', k.seen_at is null) order by k.due_on nulls last, k.created_at), '[]')
                from public.tasks k join public.profiles g on g.id = k.created_by
               where k.assigned_to = auth.uid() and k.done_at is null and k.cancelled_at is null),
    'given', (select coalesce(jsonb_agg(jsonb_build_object('id', k.id, 'title', k.title, 'note', k.note, 'due_on', k.due_on, 'created_at', k.created_at,
                       'to', coalesce(nullif(btrim(a.full_name), ''), a.email), 'by', coalesce(nullif(btrim(g.full_name), ''), g.email),
                       'seen', k.seen_at is not null, 'can_cancel', k.created_by = auth.uid() or public.has_role('admin')) order by k.due_on nulls last, k.created_at), '[]')
                from public.tasks k join public.profiles a on a.id = k.assigned_to join public.profiles g on g.id = k.created_by
               where k.done_at is null and k.cancelled_at is null and k.assigned_to <> auth.uid() and (k.created_by = auth.uid() or v_boss)),
    'done', (select coalesce(jsonb_agg(x.j order by x.done_at desc), '[]') from (
               select k.done_at, jsonb_build_object('id', k.id, 'title', k.title, 'done_at', k.done_at, 'done_note', k.done_note,
                        'by', coalesce(nullif(btrim(d.full_name), ''), d.email), 'new', k.created_by = auth.uid() and k.done_seen_at is null) as j
                 from public.tasks k join public.profiles d on d.id = k.done_by
                where k.done_at > now() - interval '14 days' and (k.created_by = auth.uid() or k.assigned_to = auth.uid())
                order by k.done_at desc limit 30) x)
  );
end;
$$;

do $$
declare f text;
begin
  foreach f in array array['can_give_tasks()', 'task_people()', 'give_task(uuid, text, text, date)', 'finish_task(uuid, text)', 'cancel_task(uuid)', 'tasks_seen()', 'my_inbox()'] loop
    execute 'revoke execute on function public.' || f || ' from public, anon';
    execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
  -- Shown at once on the person's screen.
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'tasks') then
    alter publication supabase_realtime add table public.tasks;
  end if;
end;
$$;

-- Changing an open PO, and putting a truck on the right PO from the sauda sheet (client, 30 Dec 2026).

-- 1. An open PO can be changed (quantity, vehicles, rate, party...) without closing it and making another.
--    Not below what trucks have already taken off it. Slips already made keep their rate.
create or replace function public.edit_purchase_order(p_id uuid, p jsonb, p_lines jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  po public.purchase_orders;
  l jsonb;
  v_line public.po_lines;
  v_taken numeric;
  v_used integer;
  v_trucks boolean;
  v_keep uuid[] := '{}';
  v_no integer;
  v_id uuid;
  v_type text;
  v_count integer;
  v_each numeric;
  v_kg numeric;
  v_variety uuid;
begin
  perform public.require_role('admin', 'management', 'commercial');
  select * into po from public.purchase_orders where id = p_id for update;
  if not found then raise exception 'Purchase order not found'; end if;
  if po.status <> 'open' then raise exception 'Purchase order % is %. Only an open one can be changed.', po.po_no, po.status; end if;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) = 0 then raise exception 'Keep at least one line on the order'; end if;

  perform set_config('app.reason', 'Purchase order edited', true);
  update public.purchase_orders set
    supplier_id = nullif(p ->> 'supplier_id', '')::uuid,
    broker_id = nullif(p ->> 'broker_id', '')::uuid,
    order_date = coalesce(nullif(p ->> 'order_date', '')::date, order_date),
    expected_by = nullif(p ->> 'expected_by', '')::date,
    notes = nullif(btrim(p ->> 'notes'), '')
  where id = p_id;

  select coalesce(array_agg((x ->> 'id')::uuid), '{}') into v_keep from jsonb_array_elements(p_lines) x where nullif(x ->> 'id', '') is not null;
  for v_line in select * from public.po_lines where po_id = p_id and not (id = any (v_keep)) loop
    if exists (select 1 from public.weighbridge_tickets where po_line_id = v_line.id or v_line.id = any (po_line_ids))
       or exists (select 1 from public.qc_inbound_lines where po_line_id = v_line.id)
       or exists (select 1 from public.qc_inbound_po_alloc where po_line_id = v_line.id) then
      raise exception 'Line % has trucks against it and cannot be removed.', v_line.line_no;
    end if;
    delete from public.po_lines where id = v_line.id;
  end loop;

  select coalesce(max(line_no), 0) into v_no from public.po_lines where po_id = p_id;
  for l in select * from jsonb_array_elements(p_lines) loop
    v_id := nullif(l ->> 'id', '')::uuid;
    v_variety := (l ->> 'variety_id')::uuid;
    v_type := nullif(l ->> 'vehicle_type', '');
    v_count := case when v_type is not null then (l ->> 'vehicle_count')::integer end;
    v_each := case when v_type is not null then nullif(l ->> 'kg_per_vehicle', '')::numeric end;
    v_kg := case when v_type is not null then v_count * v_each else (l ->> 'ordered_kg')::numeric end;
    if coalesce(v_kg, 0) <= 0 then raise exception 'Every line needs a quantity more than 0'; end if;
    if v_id is null then
      v_no := v_no + 1;
      insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl, vehicle_type, vehicle_count, kg_per_vehicle)
      values (p_id, v_no, v_variety, v_kg, nullif(l ->> 'rate_per_qtl', '')::numeric, v_type, v_count, v_each);
      continue;
    end if;

    select * into v_line from public.po_lines where id = v_id and po_id = p_id for update;
    if not found then raise exception 'A line does not belong to this order'; end if;
    select b.ordered_kg - b.remaining_kg, b.vehicles_used into v_taken, v_used from public.po_line_balances b where b.po_line_id = v_id;
    v_trucks := exists (select 1 from public.weighbridge_tickets where status not in ('cancelled', 'duplicate') and (po_line_id = v_id or v_id = any (po_line_ids)))
             or exists (select 1 from public.qc_inbound_lines where po_line_id = v_id);
    if v_trucks and v_variety <> v_line.variety_id then raise exception 'Line %: the variety cannot change, trucks have come against it.', v_line.line_no; end if;
    if coalesce(v_taken, 0) > 0 and (v_type is null) <> (v_line.vehicle_type is null) then
      raise exception 'Line %: trucks are already taken off it, so it stays booked by %.', v_line.line_no, case when v_line.vehicle_type is null then 'weight' else 'vehicle' end;
    end if;
    -- A line that is already over may stay as it is, but not go further down.
    if v_kg < v_line.ordered_kg and v_kg < coalesce(v_taken, 0) then
      raise exception 'Line %: % q are already taken off this PO; it cannot be made less than that.', v_line.line_no, trim(to_char(v_taken / 100, 'FM999999990.00'));
    end if;
    if v_type is not null and v_count < v_line.vehicle_count and v_count < coalesce(v_used, 0) then
      raise exception 'Line %: % vehicles are already taken off this PO; it cannot be made less than that.', v_line.line_no, v_used;
    end if;
    update public.po_lines
       set variety_id = v_variety, ordered_kg = v_kg, rate_per_qtl = nullif(l ->> 'rate_per_qtl', '')::numeric,
           vehicle_type = v_type, vehicle_count = v_count, kg_per_vehicle = v_each
     where id = v_id;
  end loop;
end;
$$;

-- 2. A truck cut on the wrong PO goes to another one; the first PO gets its quantity back.
--    Not posted yet: like the accountant's change. Posted: the deduction, slip rate and amount are worked out again.
--    Party and broker follow the new PO, unless the truck was given its own.
create or replace function public.move_truck_po(p_ticket uuid, p_from uuid, p_to uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  s public.purchase_slips;
  o record;
  n record;
  v_party uuid;
  v_broker uuid;
begin
  perform public.require_role('admin', 'management', 'accountant');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if coalesce(cardinality(t.po_line_ids), 1) > 1 then
    raise exception 'RST % is split over several POs. Change it in Assign sauda, or on its purchase slip once posted.', t.rst;
  end if;
  if t.po_line_id is distinct from p_from then raise exception 'The PO of RST % was changed meanwhile. Check it again.', t.rst; end if;
  if p_to = p_from then raise exception 'RST % is already on this PO.', t.rst; end if;
  select po.supplier_id, po.broker_id into o from public.po_lines pl join public.purchase_orders po on po.id = pl.po_id where pl.id = p_from;
  select po.supplier_id, po.broker_id into n from public.po_lines pl join public.purchase_orders po on po.id = pl.po_id where pl.id = p_to;
  if not found then raise exception 'That purchase order line was not found.'; end if;

  if t.status = 'posted' then
    select * into s from public.purchase_slips where ticket_id = p_ticket and status <> 'cancelled' order by created_at desc limit 1;
    if not found then raise exception 'RST % has no purchase slip; its PO cannot be changed here.', t.rst; end if;
    perform public.move_po_deduction(s.id, p_to);
    v_party := case when s.party_id is distinct from o.supplier_id then s.party_id else coalesce(n.supplier_id, s.party_id) end;
    v_broker := case when s.broker_id is distinct from o.broker_id then s.broker_id else n.broker_id end;
    if v_party is distinct from s.party_id or v_broker is distinct from s.broker_id then
      perform set_config('app.via_rpc', 'on', true);
      update public.purchase_slips set party_id = v_party, broker_id = v_broker where id = s.id;
      update public.weighbridge_tickets set party_id = v_party, broker_id = v_broker where id = p_ticket;
      perform public.slip_recalc(s.id);
      perform set_config('app.via_rpc', 'off', true);
    end if;
  elsif t.sauda_approved_at is not null then
    perform public.change_ticket_sauda(p_ticket, 'po', p_to);
  else
    -- Still waiting for the accountant: it keeps waiting.
    perform public.set_ticket_saudas(p_ticket,
      case when t.party_id is distinct from o.supplier_id then t.party_id else n.supplier_id end,
      case when t.broker_id is distinct from o.broker_id then t.broker_id else n.broker_id end, array[p_to]);
  end if;
end;
$$;
revoke execute on function public.edit_purchase_order(uuid, jsonb, jsonb) from public, anon;
revoke execute on function public.move_truck_po(uuid, uuid, uuid) from public, anon;
grant execute on function public.edit_purchase_order(uuid, jsonb, jsonb) to authenticated;
grant execute on function public.move_truck_po(uuid, uuid, uuid) to authenticated;

notify pgrst, 'reload schema';

commit;
