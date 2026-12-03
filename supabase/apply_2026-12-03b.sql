-- Migration 20261203000040 (Transport: outbound trucks to their destination). Run once in the Supabase SQL Editor.
begin;

-- ==== 20261203000040_transport.sql
-- Transport: track outbound (sales) trucks to their destination (client, 3 Dec 2026).
--
-- * Every sales dispatch that is posted (truck loaded and weighed out) makes a transport
--   entry automatically, with the vehicle, driver, customer, broker, SO, weight and bags.
-- * The team fills in From -> To (e.g. Barabanki -> Gandhidham), transporter, freight and the
--   estimated days to reach; the expected date follows.
-- * When the expected date has passed and the truck is not marked unloaded, it is Overdue:
--   the people who handle transport see it flagged, check with the driver / party, and tick
--   Unloaded.
-- * Three ticks per truck: Unloaded, Freight paid, Payment received (who and when is kept).
-- * A reversed dispatch cancels its transport entry.

-- ---------------------------------------------------------------------------
-- 1. Who may see and change transport
-- ---------------------------------------------------------------------------
create or replace function public.can_view_transport()
returns boolean language sql stable security definer set search_path = public
as $$ select public.has_role('admin', 'management', 'commercial', 'accountant', 'qc_head'); $$;
create or replace function public.can_edit_transport()
returns boolean language sql stable security definer set search_path = public
as $$ select public.has_role('admin', 'management', 'commercial', 'accountant'); $$;
revoke execute on function public.can_view_transport() from public, anon;
revoke execute on function public.can_edit_transport() from public, anon;
grant execute on function public.can_view_transport() to authenticated;
grant execute on function public.can_edit_transport() to authenticated;

-- ---------------------------------------------------------------------------
-- 2. The trips
-- ---------------------------------------------------------------------------
create sequence if not exists public.transport_trip_seq;
create table if not exists public.transport_trips (
  id uuid primary key default gen_random_uuid(),
  pid text not null unique default ('TR-' || lpad(nextval('public.transport_trip_seq')::text, 5, '0')),
  plant_id uuid not null references public.plants (id),
  qc_id uuid not null unique references public.qc_outbound (id),
  ticket_id uuid not null references public.weighbridge_tickets (id),
  so_id uuid references public.sales_orders (id),
  -- Kept on the trip: the accountant cannot read sales orders.
  so_no text,
  customer_id uuid references public.parties (id),
  broker_id uuid references public.brokers (id),
  rst integer not null,
  vehicle_no text not null,
  vehicle_type text,
  driver_name text,
  driver_phone text,
  variety text,
  bags integer,
  net_kg numeric(14, 2),
  dispatched_at timestamptz not null,
  -- Filled in by the team.
  from_place text,
  to_place text,
  transporter text,
  freight_amount numeric(14, 2) check (freight_amount is null or freight_amount >= 0),
  eta_days integer check (eta_days is null or eta_days between 0 and 60),
  expected_on date,
  notes text,
  -- The three ticks.
  unloaded boolean not null default false,
  unloaded_on date,
  unloaded_by uuid references public.profiles (id),
  unloaded_marked_at timestamptz,
  freight_paid boolean not null default false,
  freight_paid_by uuid references public.profiles (id),
  freight_paid_at timestamptz,
  payment_received boolean not null default false,
  payment_received_by uuid references public.profiles (id),
  payment_received_at timestamptz,
  cancelled boolean not null default false,
  cancel_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists transport_trips_open_idx on public.transport_trips (expected_on) where not unloaded and not cancelled;

alter table public.transport_trips enable row level security;
drop policy if exists transport_trips_read on public.transport_trips;
create policy transport_trips_read on public.transport_trips for select to authenticated using (public.can_view_transport());
-- Written only through the functions below.

drop trigger if exists transport_trips_touch on public.transport_trips;
create trigger transport_trips_touch before update on public.transport_trips
  for each row execute function public.touch_updated_at();
drop trigger if exists audit_transport_trips on public.transport_trips;
create trigger audit_transport_trips after insert or update or delete on public.transport_trips
  for each row execute function public.audit_trigger();

-- ---------------------------------------------------------------------------
-- 3. A posted dispatch makes the trip; a reversed one cancels it
-- ---------------------------------------------------------------------------
create or replace function public.create_transport_trip(p_qc uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  q public.qc_outbound;
  t public.weighbridge_tickets;
  v_so uuid;
  v_id uuid;
begin
  select id into v_id from public.transport_trips where qc_id = p_qc;
  if v_id is not null then return v_id; end if;
  select * into q from public.qc_outbound where id = p_qc;
  if not found or q.status <> 'posted' then return null; end if;
  select * into t from public.weighbridge_tickets where id = q.ticket_id;

  select sl.so_id into v_so from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
   where l.qc_id = q.id order by l.line_no limit 1;

  insert into public.transport_trips (plant_id, qc_id, ticket_id, so_id, so_no, customer_id, broker_id, rst, vehicle_no, vehicle_type,
                                      driver_name, driver_phone, variety, bags, net_kg, dispatched_at)
  select q.plant_id, q.id, t.id, v_so, (select so_no from public.sales_orders where id = v_so),
         coalesce((select customer_id from public.sales_orders where id = v_so), t.party_id),
         coalesce((select broker_id from public.sales_orders where id = v_so), t.broker_id),
         t.rst, t.vehicle_no, t.vehicle_type, q.driver_name, q.driver_phone,
         (select string_agg(distinct v.name, ', ') from public.qc_outbound_lines l join public.varieties v on v.id = l.variety_id where l.qc_id = q.id),
         (select sum(bags) from public.qc_outbound_lines where qc_id = q.id),
         coalesce(t.net_kg, q.loading_weight_kg, (select sum(qty_kg) from public.qc_outbound_lines where qc_id = q.id)),
         coalesce(q.posted_at, now())
  returning id into v_id;
  return v_id;
end;
$$;
revoke execute on function public.create_transport_trip(uuid) from public, anon, authenticated;

create or replace function public.qc_outbound_transport_trigger()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'posted' and old.status is distinct from 'posted' then
    -- A problem here must never stop the dispatch from posting.
    begin
      perform public.create_transport_trip(new.id);
    exception when others then
      raise warning 'Transport entry not made for dispatch %: %', new.pid, sqlerrm;
    end;
  elsif new.status = 'reversed' and old.status = 'posted' then
    update public.transport_trips set cancelled = true, cancel_reason = 'Dispatch reversed: ' || coalesce(new.reversal_reason, '')
     where qc_id = new.id and not cancelled;
  end if;
  return new;
end;
$$;
drop trigger if exists qc_outbound_transport on public.qc_outbound;
create trigger qc_outbound_transport after update of status on public.qc_outbound
  for each row execute function public.qc_outbound_transport_trigger();

-- Dispatches already posted get their entry too (no route or ETA yet).
do $$
declare r record;
begin
  for r in select id from public.qc_outbound where status = 'posted' loop
    perform public.create_transport_trip(r.id);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Changing a trip: route, ETA, freight, notes and the three ticks
-- ---------------------------------------------------------------------------
-- p keys (all optional): from_place, to_place, transporter, freight_amount, eta_days, notes,
-- driver_name, driver_phone, unloaded (bool), unloaded_on (date), freight_paid (bool),
-- payment_received (bool). The expected date is dispatch date + eta_days (India time).
create or replace function public.update_transport_trip(p_id uuid, p jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  tr public.transport_trips;
  v_eta integer;
  v_fa numeric;
  v_on date;
begin
  if not public.can_edit_transport() then
    raise exception 'PERMISSION_DENIED: only admin, management, commercial or the accountant can change transport' using errcode = '42501';
  end if;
  select * into tr from public.transport_trips where id = p_id for update;
  if not found then raise exception 'Transport entry not found'; end if;
  if tr.cancelled then raise exception '% is cancelled (%).', tr.pid, coalesce(tr.cancel_reason, 'dispatch reversed'); end if;

  begin
    v_eta := case when p ? 'eta_days' then nullif(p ->> 'eta_days', '')::integer else tr.eta_days end;
    v_fa := case when p ? 'freight_amount' then nullif(p ->> 'freight_amount', '')::numeric else tr.freight_amount end;
    v_on := case when p ? 'unloaded_on' then nullif(p ->> 'unloaded_on', '')::date else tr.unloaded_on end;
  exception when others then
    raise exception 'Days, freight and dates must be numbers / dates.';
  end;
  if v_eta is not null and (v_eta < 0 or v_eta > 60) then raise exception 'Estimated days must be between 0 and 60.'; end if;
  if v_fa is not null and v_fa < 0 then raise exception 'Freight cannot be negative.'; end if;

  update public.transport_trips set
    from_place = case when p ? 'from_place' then nullif(btrim(p ->> 'from_place'), '') else from_place end,
    to_place = case when p ? 'to_place' then nullif(btrim(p ->> 'to_place'), '') else to_place end,
    transporter = case when p ? 'transporter' then nullif(btrim(p ->> 'transporter'), '') else transporter end,
    driver_name = case when p ? 'driver_name' then nullif(btrim(p ->> 'driver_name'), '') else driver_name end,
    driver_phone = case when p ? 'driver_phone' then nullif(btrim(p ->> 'driver_phone'), '') else driver_phone end,
    notes = case when p ? 'notes' then nullif(btrim(p ->> 'notes'), '') else notes end,
    freight_amount = v_fa,
    eta_days = v_eta,
    expected_on = case when v_eta is null then null else (dispatched_at at time zone 'Asia/Kolkata')::date + v_eta end,
    unloaded = case when p ? 'unloaded' then (p ->> 'unloaded')::boolean else unloaded end,
    unloaded_on = case
      when p ? 'unloaded' and not (p ->> 'unloaded')::boolean then null
      when (p ? 'unloaded' and (p ->> 'unloaded')::boolean) or unloaded then coalesce(v_on, unloaded_on, (now() at time zone 'Asia/Kolkata')::date)
      else null end,
    unloaded_by = case when p ? 'unloaded' then case when (p ->> 'unloaded')::boolean then coalesce(case when unloaded then unloaded_by end, auth.uid()) end else unloaded_by end,
    unloaded_marked_at = case when p ? 'unloaded' then case when (p ->> 'unloaded')::boolean then coalesce(case when unloaded then unloaded_marked_at end, now()) end else unloaded_marked_at end,
    freight_paid = case when p ? 'freight_paid' then (p ->> 'freight_paid')::boolean else freight_paid end,
    freight_paid_by = case when p ? 'freight_paid' then case when (p ->> 'freight_paid')::boolean then coalesce(case when freight_paid then freight_paid_by end, auth.uid()) end else freight_paid_by end,
    freight_paid_at = case when p ? 'freight_paid' then case when (p ->> 'freight_paid')::boolean then coalesce(case when freight_paid then freight_paid_at end, now()) end else freight_paid_at end,
    payment_received = case when p ? 'payment_received' then (p ->> 'payment_received')::boolean else payment_received end,
    payment_received_by = case when p ? 'payment_received' then case when (p ->> 'payment_received')::boolean then coalesce(case when payment_received then payment_received_by end, auth.uid()) end else payment_received_by end,
    payment_received_at = case when p ? 'payment_received' then case when (p ->> 'payment_received')::boolean then coalesce(case when payment_received then payment_received_at end, now()) end else payment_received_at end
  where id = p_id;
end;
$$;
revoke execute on function public.update_transport_trip(uuid, jsonb) from public, anon;
grant execute on function public.update_transport_trip(uuid, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. The list, with status and overdue days
-- ---------------------------------------------------------------------------
create or replace view public.transport_trip_list with (security_invoker = true) as
select tr.*,
       pa.name as customer, br.name as broker,
       (select coalesce(full_name, email) from public.profiles where id = tr.unloaded_by) as unloaded_by_name,
       (select coalesce(full_name, email) from public.profiles where id = tr.freight_paid_by) as freight_paid_by_name,
       (select coalesce(full_name, email) from public.profiles where id = tr.payment_received_by) as payment_received_by_name,
       case
         when tr.cancelled then 'cancelled'
         when tr.unloaded and tr.freight_paid and tr.payment_received then 'closed'
         when tr.unloaded then 'unloaded'
         when tr.expected_on is not null and tr.expected_on < (now() at time zone 'Asia/Kolkata')::date then 'overdue'
         else 'in_transit' end as trip_status,
       case when not tr.unloaded and not tr.cancelled and tr.expected_on is not null
            then greatest(0, (now() at time zone 'Asia/Kolkata')::date - tr.expected_on) else 0 end as days_overdue
from public.transport_trips tr
left join public.parties pa on pa.id = tr.customer_id
left join public.brokers br on br.id = tr.broker_id;

-- For the header alert: trucks past their expected date and not marked unloaded.
create or replace function public.transport_overdue_count()
returns integer language sql stable security definer set search_path = public as $$
  select case when public.can_edit_transport() then (
    select count(*)::integer from public.transport_trips
    where not unloaded and not cancelled and expected_on is not null
      and expected_on < (now() at time zone 'Asia/Kolkata')::date) else 0 end;
$$;
revoke execute on function public.transport_overdue_count() from public, anon;
grant execute on function public.transport_overdue_count() to authenticated;

commit;
