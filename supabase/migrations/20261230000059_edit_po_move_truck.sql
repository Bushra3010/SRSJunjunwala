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
