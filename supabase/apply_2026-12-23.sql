-- Migration 20261223000049 (claim per quintal on some of the bags). Run once in the Supabase SQL Editor.
begin;

-- ==== 20261223000049_claim_per_qtl_on_bags.sql
-- Claim per quintal on some of the bags (client, 23 Dec 2026).
--
-- Sometimes only part of a truck carries a claim: "Rs 100/q on 40 bags". The bags are not
-- weighed separately, so their weight is taken on the truck's average:
--   weight per bag = net weight / bags unloaded        10,000 kg / 200 bags = 50 kg
--   claim weight   = claim bags x weight per bag        40 x 50 kg = 20 q
--   claim          = claim weight x rate per quintal    20 q x Rs 100 = Rs 2,000
-- The QC man enters the rate and the number of bags; the net weight is not known at QC, so
-- the amount is worked out when the slip is built. The slip line carries the working.

alter table public.qc_inbound add column if not exists claim_bags integer check (claim_bags is null or claim_bags > 0);
alter table public.qc_inbound drop constraint if exists qc_inbound_claim_basis_check;
alter table public.qc_inbound add constraint qc_inbound_claim_basis_check
  check (claim_basis in ('total', 'per_qtl', 'per_qtl_bags'));

create or replace function public.create_purchase_slip(p_qc uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  q public.qc_inbound;
  t public.weighbridge_tickets;
  s public.purchase_slips;
  v_id uuid;
  v_params jsonb;
  v_variety uuid;
  v_broker_rate numeric;
  d record;
  v_rate numeric;
  v_type_value numeric;
  v_claim_per_q boolean;
  v_claim_bags boolean;
  v_unloaded integer;
  v_claim_kg numeric;
  v_prev text := coalesce(current_setting('app.via_rpc', true), 'off');
begin
  select id into v_id from public.purchase_slips where qc_id = p_qc and status <> 'cancelled';
  if v_id is not null then return v_id; end if;
  select * into q from public.qc_inbound where id = p_qc;
  if not found or q.status <> 'posted' then raise exception 'Only posted unloading QC gets a purchase slip.'; end if;
  select * into t from public.weighbridge_tickets where id = q.ticket_id;

  -- The variety with the most bags decides the parameters (a truck is normally one variety).
  select variety_id into v_variety from public.qc_inbound_lines where qc_id = q.id order by sacks_received desc, line_no limit 1;
  v_params := public.slip_params_for(v_variety);
  v_claim_per_q := q.claim_basis = 'per_qtl' and coalesce(q.claim_rate, 0) > 0;

  perform set_config('app.via_rpc', 'on', true);
  insert into public.purchase_slips (plant_id, qc_id, ticket_id, slip_date, rst, vehicle_no, vehicle_type, party_id, broker_id, location_id,
                                     variety, bags_total, bags_rejected, bag_status, moisture_pct, ticket_net_kg, net_kg, rate_per_qtl,
                                     claim_details, params)
  select q.plant_id, q.id, t.id, (coalesce(q.posted_at, now()) at time zone 'Asia/Kolkata')::date, t.rst, t.vehicle_no, t.vehicle_type,
         coalesce(q.supplier_id, (select po.supplier_id from public.qc_inbound_lines l join public.po_lines pl on pl.id = l.po_line_id
                                  join public.purchase_orders po on po.id = pl.po_id where l.qc_id = q.id order by l.line_no limit 1)),
         coalesce(q.broker_id, (select po.broker_id from public.qc_inbound_lines l join public.po_lines pl on pl.id = l.po_line_id
                                join public.purchase_orders po on po.id = pl.po_id where l.qc_id = q.id order by l.line_no limit 1)),
         q.location_id,
         (select string_agg(distinct v.name, ', ') from public.qc_inbound_lines l join public.varieties v on v.id = l.variety_id where l.qc_id = q.id),
         -- Every bag on the truck: accepted and rejected together.
         coalesce((select sum(sacks_received) from public.qc_inbound_lines where qc_id = q.id), 0),
         coalesce((select sum(rejected_bags + returned_sacks) from public.qc_inbound_lines where qc_id = q.id), 0),
         q.bag_status,
         (select round(sum(moisture_pct * sacks_received) / nullif(sum(sacks_received), 0), 2) from public.qc_inbound_lines where qc_id = q.id),
         t.net_kg,
         -- Paid on the weighbridge net, with nothing taken off it.
         t.net_kg,
         (select round(sum(l.line_net_kg * pl.rate_per_qtl) / nullif(sum(l.line_net_kg), 0), 2)
          from public.qc_inbound_lines l join public.po_lines pl on pl.id = l.po_line_id
          where l.qc_id = q.id and pl.rate_per_qtl is not null),
         nullif(btrim(q.claim_details), ''),
         v_params
  returning * into s;

  -- Bags unloaded (accepted). A claim on some of them needs at least one.
  v_unloaded := s.bags_total - s.bags_rejected;
  v_claim_bags := q.claim_basis = 'per_qtl_bags' and coalesce(q.claim_rate, 0) > 0 and coalesce(q.claim_bags, 0) > 0 and v_unloaded > 0;

  select nullif(commission_per_qtl, 0) into v_broker_rate from public.brokers where id = s.broker_id;

  for d in select * from public.purchase_deduction_types where active order by sort_order, code loop
    continue when d.basis = 'brokerage' and s.broker_id is null;
    -- The variety's own value when it has one, else the default.
    v_type_value := coalesce((v_params -> 'types' -> d.code ->> 'value')::numeric, d.value);
    if d.code = 'claim' and v_claim_bags then
      -- Per quintal on some of the bags: average bag weight = net weight / unloaded bags.
      v_claim_kg := round(s.net_kg * q.claim_bags / v_unloaded, 2);
      insert into public.purchase_slip_lines (slip_id, code, label, basis, rate, amount, manual_amount, pending, note, sort_order)
      values (s.id, d.code, d.label, 'manual', null, round(v_claim_kg / 100 * q.claim_rate), true, false,
              concat_ws(' · ',
                format('%s bags x %s kg = %s q @ %s/q', q.claim_bags, round(s.net_kg / v_unloaded, 2),
                       round(v_claim_kg / 100, 2), trim(trailing '.' from trim(trailing '0' from q.claim_rate::text))),
                nullif(btrim(q.claim_details), '')),
              d.sort_order);
      continue;
    end if;
    if d.code = 'claim' and v_claim_per_q then
      insert into public.purchase_slip_lines (slip_id, code, label, basis, rate, amount, manual_amount, pending, note, sort_order)
      values (s.id, d.code, d.label, 'per_qtl', q.claim_rate, 0, false, false, nullif(btrim(q.claim_details), ''), d.sort_order);
      continue;
    end if;
    v_rate := case
      when d.basis = 'brokerage' then coalesce(v_broker_rate, v_type_value)
      when d.basis = 'manual' then null
      else public.slip_line_rate(s, d.code, d.basis, v_type_value) end;
    insert into public.purchase_slip_lines (slip_id, code, label, basis, rate, amount, manual_amount, pending, note, sort_order)
    values (s.id, d.code, d.label, d.basis, case when d.entered_later then null else v_rate end,
            case when d.code = 'claim' then coalesce(q.claim_amount, 0) else 0 end,
            d.basis = 'manual',
            d.entered_later or (d.basis = 'dhalta' and s.bag_status is null) or (d.basis = 'khad' and s.khad_pct is null),
            case when d.code = 'claim' then nullif(btrim(q.claim_details), '') end, d.sort_order);
  end loop;

  perform public.slip_recalc(s.id);
  perform set_config('app.via_rpc', v_prev, true);
  return s.id;
end;
$$;
revoke execute on function public.create_purchase_slip(uuid) from public, anon, authenticated;

-- The weighbridge slip (receiving details) also says how many bags the claim is on.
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
               'rate_per_qtl', case when q.claim_basis in ('per_qtl', 'per_qtl_bags') then q.claim_rate end,
               -- per_qtl_bags: the rate applies to these bags only, at the truck's average bag weight.
               'bags', case when q.claim_basis = 'per_qtl_bags' then q.claim_bags end,
               'amount', case when q.claim_basis = 'total' then q.claim_amount end,
               'reason', q.claim_details) end,
    'remarks', q.notes,
    'lines', v_lines);
end;
$$;
revoke execute on function public.wb_receiving_json(public.weighbridge_tickets) from public, anon, authenticated;

commit;
