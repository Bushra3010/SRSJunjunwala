-- Apply to live: 2026-12-10. Migration 20261210000043 (receiving details inside every purchase ticket).
begin;
-- Weighbridge API: receiving details inside every purchase ticket (client, 10 Dec 2026).
--
-- The weighbridge software prints a receiving slip for the driver once the truck is unloaded:
-- moisture, bags received or returned, bags accepted / rejected. Until now that came only from
-- GET /tickets/{id}/receiving. Now every ticket the API returns (create, update, get, list)
-- carries the same "receiving" block for an inbound (purchase) truck, and null for a sales truck.
-- No rates or amounts payable are sent, only the claim the QC man recorded.

-- One place that builds the receiving block for a ticket.
create or replace function public.wb_receiving_json(t public.weighbridge_tickets)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  q public.qc_inbound;
  v_lines jsonb;
  v_total integer;
  v_rejected integer;
  v_returned integer;
  v_moisture numeric;
begin
  if t.id is null or t.direction <> 'inbound' then
    return null;
  end if;

  select * into q from public.qc_inbound
   where ticket_id = t.id and status in ('draft', 'submitted', 'posted')
   order by created_at desc limit 1;

  if not found then
    return jsonb_build_object('qc_status', 'not_started', 'final', false);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'variety', v.name,
           'moisture_pct', l.moisture_pct,
           'bags_total', l.sacks_received,
           'bags_accepted', l.sacks_received - l.rejected_bags - l.returned_sacks,
           'bags_rejected', l.rejected_bags,
           'bags_returned', l.returned_sacks) order by l.line_no), '[]'::jsonb),
         coalesce(sum(l.sacks_received), 0), coalesce(sum(l.rejected_bags), 0), coalesce(sum(l.returned_sacks), 0),
         -- Weighted by bags when a truck carries more than one variety.
         round(sum(l.moisture_pct * l.sacks_received) / nullif(sum(l.sacks_received), 0), 2)
    into v_lines, v_total, v_rejected, v_returned, v_moisture
    from public.qc_inbound_lines l join public.varieties v on v.id = l.variety_id
   where l.qc_id = q.id;

  return jsonb_build_object(
    'qc_status', q.status,
    -- Submitted or posted: the QC man has finished; a draft may still change.
    'final', q.status in ('submitted', 'posted'),
    'qc_no', q.pid,
    'qc_at', coalesce(q.submitted_at, q.updated_at),
    'party', (select name from public.parties where id = coalesce(q.supplier_id, t.party_id)),
    'broker', (select name from public.brokers where id = coalesce(q.broker_id, t.broker_id)),
    'variety', (select string_agg(x ->> 'variety', ', ') from jsonb_array_elements(v_lines) x),
    'moisture_pct', v_moisture,
    'bag_status', q.bag_status,
    'bags_total', v_total,
    'bags_accepted', v_total - v_rejected - v_returned,
    'bags_rejected', v_rejected,
    'bags_returned', v_returned,
    'claim', case when coalesce(q.claim_amount, 0) > 0 or coalesce(q.claim_rate, 0) > 0 then jsonb_build_object(
               'basis', q.claim_basis,
               'rate_per_qtl', case when q.claim_basis = 'per_qtl' then q.claim_rate end,
               'amount', case when q.claim_basis = 'total' then q.claim_amount end,
               'reason', q.claim_details) end,
    'remarks', q.notes,
    'lines', v_lines);
end;
$$;
revoke execute on function public.wb_receiving_json(public.weighbridge_tickets) from public, anon, authenticated;

-- GET /tickets/{id}/receiving: same answer as before, now built by the shared function.
create or replace function public.wb_api_ticket_receiving(p_key_hash text, p_ref text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  d public.weighbridge_devices := public.wb_api_device(p_key_hash);
  t public.weighbridge_tickets := public.wb_api_find(d, p_ref);
begin
  if t.direction <> 'inbound' then
    raise exception 'VALIDATION: receiving details are for purchase (inbound) trucks; RST % is a sales truck', t.rst;
  end if;
  return jsonb_build_object(
    'ticket', jsonb_build_object('id', t.id, 'pid', t.pid, 'rst', t.rst, 'ticket_ref', t.ticket_ref, 'vehicle_no', t.vehicle_no),
    'receiving', public.wb_receiving_json(t));
end;
$$;
revoke execute on function public.wb_api_ticket_receiving(text, text) from public, anon, authenticated;
grant execute on function public.wb_api_ticket_receiving(text, text) to service_role;

-- Every ticket object the API returns: the weighbridge fields plus "receiving".
create or replace function public.wb_api_ticket_json(t public.weighbridge_tickets)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', t.id, 'pid', t.pid, 'rst', t.rst,
    'rst_cycle', (select label from public.rst_cycles where id = t.cycle_id),
    'vehicle_no', t.vehicle_no, 'vehicle_type', t.vehicle_type, 'direction', t.direction,
    'gross_kg', t.gross_kg, 'tare_kg', t.tare_kg, 'net_kg', t.net_kg,
    'second_weight_pending', (t.gross_kg is null or t.tare_kg is null),
    'status', t.status, 'exception_reason', t.exception_reason,
    'ticket_ref', t.ticket_ref, 'weighed_at', t.weighed_at,
    'created_at', t.created_at, 'updated_at', t.updated_at,
    'receiving', public.wb_receiving_json(t));
$$;
revoke execute on function public.wb_api_ticket_json(public.weighbridge_tickets) from public, anon, authenticated;
commit;
