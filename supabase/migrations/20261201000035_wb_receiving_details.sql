-- Weighbridge API: receiving details for the slip (client, 1 Dec 2026).
--
-- GET /api/weighbridge/v1/tickets/{id}/receiving — the weighbridge software prints the
-- purchase QC result on its slip as the supplier's receiving note: moisture, bags received
-- or returned, bags accepted / rejected, and the claim. Purchase (inbound) trucks only.
-- No rates or amounts payable are sent, only the claim the QC man recorded.

create or replace function public.wb_api_ticket_receiving(p_key_hash text, p_ref text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  d public.weighbridge_devices := public.wb_api_device(p_key_hash);
  t public.weighbridge_tickets := public.wb_api_find(d, p_ref);
  q public.qc_inbound;
  v_lines jsonb;
  v_total integer;
  v_rejected integer;
  v_returned integer;
  v_moisture numeric;
begin
  if t.direction <> 'inbound' then
    raise exception 'VALIDATION: receiving details are for purchase (inbound) trucks; RST % is a sales truck', t.rst;
  end if;

  select * into q from public.qc_inbound
   where ticket_id = t.id and status in ('draft', 'submitted', 'posted')
   order by created_at desc limit 1;

  if not found then
    return jsonb_build_object(
      'ticket', jsonb_build_object('id', t.id, 'pid', t.pid, 'rst', t.rst, 'ticket_ref', t.ticket_ref, 'vehicle_no', t.vehicle_no),
      'receiving', jsonb_build_object('qc_status', 'not_started', 'final', false));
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
    'ticket', jsonb_build_object('id', t.id, 'pid', t.pid, 'rst', t.rst, 'ticket_ref', t.ticket_ref, 'vehicle_no', t.vehicle_no),
    'receiving', jsonb_build_object(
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
      'lines', v_lines));
end;
$$;
revoke execute on function public.wb_api_ticket_receiving(text, text) from public, anon, authenticated;
grant execute on function public.wb_api_ticket_receiving(text, text) to service_role;
