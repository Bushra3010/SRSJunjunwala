-- Apply to live: 2026-12-16. Migration 20261216000044 (purchase QC posts on its own, sales freight + 1% TDS, sauda terms, admin-only SO edit).
begin;
-- Client changes, 16 Dec 2026.
--
-- 1. Purchase QC needs no manager approval: a submitted purchase QC posts on its own as soon as
--    the truck's weighing is complete (at submit, or later when the tare is recorded).
--    Setting purchase_qc_approval: 0 = post on its own (default), 1 = a manager approves again.
-- 2. Sales: the manager who approves & posts a dispatch enters the transporter and the freight
--    per quintal. Freight = rate x net weight (quintals); 1% TDS (setting freight_tds_pct) is
--    deducted, so the transporter is owed freight - TDS. Kept on the Transport entry.
-- 3. Sales order: the sauda terms (F.O.R place, billing name, packing, CD, brokerage, quality,
--    loading from).
-- 4. Sales order: once created, only an admin can change it (status changes stay as before).

insert into public.calc_settings (key, value, description) values
  ('purchase_qc_approval', 0, 'Purchase QC: 1 = a manager approves & posts each truck; 0 = posts on its own once QC is submitted and the truck is weighed'),
  ('freight_tds_pct', 1, 'TDS % deducted from the transporter''s freight on sales dispatches')
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- 1. Purchase QC posts on its own
-- ---------------------------------------------------------------------------
create or replace function public.post_qc_inbound(p_id uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  q public.qc_inbound;
  t public.weighbridge_tickets;
  v_total_sacks numeric;
  v_base numeric;
  r record;
  v_net numeric;
  v_rej numeric;
  v_ded numeric;
  v_lot text;
begin
  -- Purchase QC posts on its own once QC is submitted and the truck is weighed (10 Dec 2026);
  -- qc_inbound_try_auto_post() sets app.qc_auto_post. A manager can still post by hand.
  if coalesce(current_setting('app.qc_auto_post', true), '') <> 'on' then
    perform public.require_role('qc_head', 'admin');
  end if;
  select * into q from public.qc_inbound where id = p_id for update;
  if not found then raise exception 'QC record not found'; end if;
  if q.status <> 'submitted' then raise exception 'Only submitted records can be posted (current: %)', q.status; end if;

  select * into t from public.weighbridge_tickets where id = q.ticket_id for update;
  if t.net_kg is null then
    raise exception 'Weighing is incomplete for % (RST %). Record the tare weight before posting.', t.pid, t.rst;
  end if;

  select sum(sacks_received) into v_total_sacks from public.qc_inbound_lines where qc_id = p_id;
  v_base := public.calc_setting('moisture_base_pct', 14);

  perform set_config('app.via_rpc', 'on', true);

  for r in select * from public.qc_inbound_lines where qc_id = p_id order by line_no loop
    -- This line's share of the weighbridge net. sacks_received is every bag on
    -- the truck for this variety, accepted and rejected together.
    v_net := round(t.net_kg * r.sacks_received / v_total_sacks, 2);
    -- Recorded for reporting only. Neither figure is taken off the weight.
    v_rej := round(v_net * (r.rejected_bags + r.returned_sacks) / r.sacks_received, 2);
    v_ded := round(v_net * greatest(0, r.moisture_pct - v_base) / 100, 2);
    v_lot := public.next_lot_no();

    update public.qc_inbound_lines
    set line_net_kg = v_net,
        rejected_kg = v_rej,
        moisture_deduction_kg = v_ded,
        accepted_kg = v_net,
        lot_no = v_lot
    where id = r.id;

    if v_net > 0 then
      insert into public.stock_movements
        (plant_id, movement_type, variety_id, location_id, lot_no, qty_kg, reference_type, reference_id, reference_no, note)
      values
        (q.plant_id, 'receipt', r.variety_id, q.location_id, v_lot, v_net,
         'qc_inbound', q.id, q.pid, 'RST ' || t.rst || ' · ' || t.vehicle_no);
    end if;
  end loop;

  update public.qc_inbound
  set status = 'posted', posted_by = auth.uid(), posted_at = now(),
      calc_snapshot = jsonb_build_object(
        'method', 'weighbridge-net-v2',
        'moisture_base_pct', v_base,
        'ticket_net_kg', t.net_kg,
        'total_sacks', v_total_sacks,
        'note', 'Rejected bags and moisture are recorded but never reduce the weight.')
  where id = p_id;

  perform public.set_ticket_status(q.ticket_id, 'posted');
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- Posts a submitted purchase QC when its truck is fully weighed. Returns true when it posted.
-- A failure never blocks the caller: the QC stays submitted and a manager can post it by hand.
create or replace function public.qc_inbound_try_auto_post(p_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_ok boolean;
begin
  if public.calc_setting('purchase_qc_approval', 0) <> 0 then return false; end if;
  select q.status = 'submitted' and t.net_kg is not null into v_ok
    from public.qc_inbound q join public.weighbridge_tickets t on t.id = q.ticket_id
   where q.id = p_id;
  if not coalesce(v_ok, false) then return false; end if;
  perform set_config('app.qc_auto_post', 'on', true);
  begin
    perform public.post_qc_inbound(p_id);
  exception when others then
    perform set_config('app.qc_auto_post', 'off', true);
    raise warning 'Purchase QC % not posted automatically: %', p_id, sqlerrm;
    return false;
  end;
  perform set_config('app.qc_auto_post', 'off', true);
  return true;
end;
$$;
revoke execute on function public.qc_inbound_try_auto_post(uuid) from public, anon, authenticated;

-- Run at commit, after the caller has finished (submit, or the second weight being saved).
create or replace function public.qc_inbound_auto_post_trigger()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  r record;
begin
  if tg_table_name = 'qc_inbound' then
    if new.status = 'submitted' then
      perform public.qc_inbound_try_auto_post(new.id);
    end if;
  elsif new.direction = 'inbound' and new.net_kg is not null then
    for r in select id from public.qc_inbound where ticket_id = new.id and status = 'submitted' loop
      perform public.qc_inbound_try_auto_post(r.id);
    end loop;
  end if;
  return null;
end;
$$;
drop trigger if exists qc_inbound_auto_post on public.qc_inbound;
create constraint trigger qc_inbound_auto_post after update of status on public.qc_inbound
  deferrable initially deferred for each row
  when (new.status = 'submitted' and old.status is distinct from 'submitted')
  execute function public.qc_inbound_auto_post_trigger();
drop trigger if exists ticket_inbound_auto_post on public.weighbridge_tickets;
create constraint trigger ticket_inbound_auto_post after update of net_kg on public.weighbridge_tickets
  deferrable initially deferred for each row
  when (old.net_kg is null and new.net_kg is not null)
  execute function public.qc_inbound_auto_post_trigger();

-- Trucks already waiting for approval with both weights are posted now.
do $$
declare r record; n integer := 0;
begin
  for r in select q.id from public.qc_inbound q join public.weighbridge_tickets t on t.id = q.ticket_id
            where q.status = 'submitted' and t.net_kg is not null order by q.submitted_at loop
    if public.qc_inbound_try_auto_post(r.id) then n := n + 1; end if;
  end loop;
  raise notice 'Purchase QC posted now: %', n;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Sales: transporter, freight per quintal, 1% TDS
-- ---------------------------------------------------------------------------
alter table public.transport_trips add column if not exists freight_rate_per_qtl numeric(10, 2)
  check (freight_rate_per_qtl is null or freight_rate_per_qtl >= 0);
alter table public.transport_trips add column if not exists tds_pct numeric(5, 2)
  check (tds_pct is null or tds_pct between 0 and 100);

-- With a rate per quintal, freight = rate x net weight; TDS % is fixed when freight is first set.
create or replace function public.transport_freight_calc()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.freight_rate_per_qtl is not null and new.net_kg is not null then
    new.freight_amount := round(new.freight_rate_per_qtl * new.net_kg / 100, 2);
  end if;
  if new.freight_amount is not null and new.tds_pct is null then
    new.tds_pct := public.calc_setting('freight_tds_pct', 1);
  end if;
  return new;
end;
$$;
drop trigger if exists transport_freight_calc on public.transport_trips;
create trigger transport_freight_calc before insert or update on public.transport_trips
  for each row execute function public.transport_freight_calc();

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
  if p ? 'freight_rate_per_qtl' and nullif(p ->> 'freight_rate_per_qtl', '') is not null then
    begin
      if (p ->> 'freight_rate_per_qtl')::numeric < 0 then raise exception 'neg'; end if;
    exception when others then
      raise exception 'Freight per quintal must be a number, 0 or more.';
    end;
  end if;

  update public.transport_trips set
    from_place = case when p ? 'from_place' then nullif(btrim(p ->> 'from_place'), '') else from_place end,
    to_place = case when p ? 'to_place' then nullif(btrim(p ->> 'to_place'), '') else to_place end,
    transporter = case when p ? 'transporter' then nullif(btrim(p ->> 'transporter'), '') else transporter end,
    driver_name = case when p ? 'driver_name' then nullif(btrim(p ->> 'driver_name'), '') else driver_name end,
    driver_phone = case when p ? 'driver_phone' then nullif(btrim(p ->> 'driver_phone'), '') else driver_phone end,
    notes = case when p ? 'notes' then nullif(btrim(p ->> 'notes'), '') else notes end,
    freight_rate_per_qtl = case when p ? 'freight_rate_per_qtl' then nullif(p ->> 'freight_rate_per_qtl', '')::numeric else freight_rate_per_qtl end,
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

drop view if exists public.transport_trip_list;
create view public.transport_trip_list with (security_invoker = true) as
select tr.*,
       pa.name as customer, br.name as broker,
       -- 1% TDS (setting freight_tds_pct) is held back from the transporter's freight.
       round(coalesce(tr.freight_amount, 0) * coalesce(tr.tds_pct, 0) / 100, 2) as tds_amount,
       case when tr.freight_amount is null then null
            else tr.freight_amount - round(tr.freight_amount * coalesce(tr.tds_pct, 0) / 100, 2) end as freight_payable,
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

grant select on public.transport_trip_list to authenticated;

-- Approve & post a sales dispatch with its transporter and freight per quintal (both optional).
create or replace function public.post_qc_outbound_with_freight(
  p_id uuid, p_override_reason text default null, p_transporter text default null, p_freight_rate numeric default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_freight_rate is not null and p_freight_rate < 0 then
    raise exception 'Freight per quintal cannot be negative.';
  end if;
  perform public.post_qc_outbound(p_id, p_override_reason);
  if nullif(btrim(p_transporter), '') is not null or p_freight_rate is not null then
    perform public.create_transport_trip(p_id);
    update public.transport_trips
       set transporter = coalesce(nullif(btrim(p_transporter), ''), transporter),
           freight_rate_per_qtl = coalesce(p_freight_rate, freight_rate_per_qtl)
     where qc_id = p_id;
  end if;
end;
$$;
revoke execute on function public.post_qc_outbound_with_freight(uuid, text, text, numeric) from public, anon;
grant execute on function public.post_qc_outbound_with_freight(uuid, text, text, numeric) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Sales order: sauda terms
-- ---------------------------------------------------------------------------
alter table public.sales_orders
  add column if not exists for_place text,
  add column if not exists billing_name text,
  add column if not exists packing_kg numeric(8, 2) check (packing_kg is null or packing_kg > 0),
  add column if not exists cd_pct numeric(5, 2) check (cd_pct is null or cd_pct between 0 and 100),
  add column if not exists cd_days integer check (cd_days is null or cd_days between 0 and 365),
  add column if not exists brokerage_pct numeric(5, 2) check (brokerage_pct is null or brokerage_pct between 0 and 100),
  add column if not exists moisture_max_pct numeric(5, 2) check (moisture_max_pct is null or moisture_max_pct between 0 and 100),
  add column if not exists daane_g numeric(8, 2) check (daane_g is null or daane_g >= 0),
  add column if not exists kett numeric(6, 2) check (kett is null or kett >= 0),
  add column if not exists grain_length_mm numeric(5, 2) check (grain_length_mm is null or grain_length_mm > 0),
  add column if not exists loading_from date;

-- ---------------------------------------------------------------------------
-- 4. Sales order: only an admin changes an order once it is made
-- ---------------------------------------------------------------------------
create or replace function public.so_admin_only_edit()
returns trigger language plpgsql set search_path = public as $$
begin
  if public.has_role('admin') or coalesce(current_setting('app.via_rpc', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  if tg_table_name = 'sales_orders' then
    -- Closing, cancelling or reopening stays with management / commercial.
    if (to_jsonb(new) - array['status', 'status_reason', 'updated_at']) is distinct from (to_jsonb(old) - array['status', 'status_reason', 'updated_at']) then
      raise exception 'Only an admin can change a sales order once it is made.' using errcode = '42501';
    end if;
    return new;
  end if;
  -- so_lines: lines are added only while the order is being created (same person, first minutes).
  if tg_op = 'INSERT' and exists (select 1 from public.sales_orders s where s.id = new.so_id
                                    and s.created_by = auth.uid() and s.created_at > now() - interval '10 minutes') then
    return new;
  end if;
  raise exception 'Only an admin can change a sales order once it is made.' using errcode = '42501';
end;
$$;
drop trigger if exists so_admin_only_edit on public.sales_orders;
create trigger so_admin_only_edit before update on public.sales_orders
  for each row execute function public.so_admin_only_edit();
drop trigger if exists so_lines_admin_only_edit on public.so_lines;
create trigger so_lines_admin_only_edit before insert or update or delete on public.so_lines
  for each row execute function public.so_admin_only_edit();

-- Admin edit of a whole sales order: header, terms and lines in one go.
-- p_lines: [{"id"?: uuid, "variety_id": uuid, "ordered_kg": n, "rate_per_qtl": n|null}]. A line
-- left out is removed. A line already dispatched against keeps its variety, cannot go below what
-- is dispatched, and cannot be removed.
create or replace function public.edit_sales_order(p_id uuid, p jsonb, p_lines jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  so public.sales_orders;
  l jsonb;
  v_line public.so_lines;
  v_done numeric;
  v_keep uuid[] := '{}';
  v_no integer := 0;
  v_id uuid;
begin
  perform public.require_role('admin');
  select * into so from public.sales_orders where id = p_id for update;
  if not found then raise exception 'Sales order not found'; end if;
  if jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'Keep at least one line on the order';
  end if;

  begin
    update public.sales_orders set
      customer_id = coalesce(nullif(p ->> 'customer_id', '')::uuid, customer_id),
      order_date = coalesce(nullif(p ->> 'order_date', '')::date, order_date),
      required_by = nullif(p ->> 'required_by', '')::date,
      notes = nullif(btrim(p ->> 'notes'), ''),
      for_place = nullif(btrim(p ->> 'for_place'), ''),
      billing_name = nullif(btrim(p ->> 'billing_name'), ''),
      packing_kg = nullif(p ->> 'packing_kg', '')::numeric,
      cd_pct = nullif(p ->> 'cd_pct', '')::numeric,
      cd_days = nullif(p ->> 'cd_days', '')::integer,
      brokerage_pct = nullif(p ->> 'brokerage_pct', '')::numeric,
      moisture_max_pct = nullif(p ->> 'moisture_max_pct', '')::numeric,
      daane_g = nullif(p ->> 'daane_g', '')::numeric,
      kett = nullif(p ->> 'kett', '')::numeric,
      grain_length_mm = nullif(p ->> 'grain_length_mm', '')::numeric,
      loading_from = nullif(p ->> 'loading_from', '')::date
    where id = p_id;
  exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow then
    raise exception 'Check the numbers and dates in the order details.';
  end;

  -- Lines kept (by id), checked against what is already dispatched.
  for l in select * from jsonb_array_elements(p_lines) loop
    v_id := nullif(l ->> 'id', '')::uuid;
    if v_id is not null then v_keep := v_keep || v_id; end if;
  end loop;
  for v_line in select * from public.so_lines where so_id = p_id and not (id = any(v_keep)) loop
    select coalesce(sum(dispatched_kg), 0) into v_done from public.so_line_balances where so_line_id = v_line.id;
    if v_done > 0 or exists (select 1 from public.qc_outbound_lines where so_line_id = v_line.id)
       or exists (select 1 from public.weighbridge_tickets where so_line_id = v_line.id) then
      raise exception 'Line % has trucks against it and cannot be removed', v_line.line_no;
    end if;
    delete from public.so_lines where id = v_line.id;
  end loop;

  -- Renumber after the highest kept line so new numbers never clash.
  select coalesce(max(line_no), 0) into v_no from public.so_lines where so_id = p_id;
  for l in select * from jsonb_array_elements(p_lines) loop
    v_id := nullif(l ->> 'id', '')::uuid;
    if coalesce((l ->> 'ordered_kg')::numeric, 0) <= 0 then raise exception 'Every line needs a quantity more than 0'; end if;
    if v_id is null then
      v_no := v_no + 1;
      insert into public.so_lines (so_id, line_no, variety_id, ordered_kg, rate_per_qtl)
      values (p_id, v_no, (l ->> 'variety_id')::uuid, (l ->> 'ordered_kg')::numeric, nullif(l ->> 'rate_per_qtl', '')::numeric);
    else
      select * into v_line from public.so_lines where id = v_id and so_id = p_id;
      if not found then raise exception 'A line does not belong to this order'; end if;
      select coalesce(sum(dispatched_kg), 0) into v_done from public.so_line_balances where so_line_id = v_id;
      if v_done > 0 and (l ->> 'variety_id')::uuid <> v_line.variety_id then
        raise exception 'Line %: the variety cannot change after dispatch', v_line.line_no;
      end if;
      if (l ->> 'ordered_kg')::numeric < v_done then
        raise exception 'Line %: quantity cannot go below the % kg already dispatched', v_line.line_no, v_done;
      end if;
      update public.so_lines set variety_id = (l ->> 'variety_id')::uuid, ordered_kg = (l ->> 'ordered_kg')::numeric,
             rate_per_qtl = nullif(l ->> 'rate_per_qtl', '')::numeric
       where id = v_id;
    end if;
  end loop;
end;
$$;
revoke execute on function public.edit_sales_order(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.edit_sales_order(uuid, jsonb, jsonb) to authenticated;
commit;
