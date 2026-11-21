-- =====================================================================
-- SRS Overseas Factory ERP — schema update, 22 November 2026
-- =====================================================================
-- Migrations 22, 23, 24 and 25 in one transaction. Paste the whole file
-- into the Supabase SQL editor and run it. It is all-or-nothing: if any
-- statement fails, nothing is applied.
--
--   22  weighbridge machine import (wb_import_ticket)
--   23  khad 8% rule + the weighbridge net is never reduced
--   24  sales entry by QC (loading details, broker on sales orders)
--   25  sauda / party / broker on the weighbridge ticket
--
-- Safe to re-run: every statement is guarded or a CREATE OR REPLACE.
-- Run supabase/reset_test_data.sql AFTER this, not before.
-- =====================================================================

begin;


-- ====================================================================
-- 20261122000022_weighbridge_import.sql
-- ====================================================================
-- Weighbridge machine integration (22 Nov 2026).
--
-- The weighbridge vendor exposes a read-only GET endpoint; this ERP polls it and
-- feeds each weighing record in through public.wb_import_ticket().
--
-- Why a separate function instead of complete_weighing(): the poller runs on the
-- server with no signed-in user, so require_role() / auth.uid() cannot be used.
-- This function is security definer, callable by service_role only, and does the
-- same weight checks complete_weighing() does.
--
-- It is idempotent. Polling the same record twice does nothing the second time:
--   * first sight of a record            -> insert the ticket (first weighing)
--   * record comes back with the second weight -> fill the missing weight
--   * nothing new                        -> 'unchanged'
-- Without this, a re-poll would insert a second row and the classify trigger
-- would mark it 'duplicate'.

-- The vendor's own record id, so a re-poll finds the same ticket.
create unique index if not exists weighbridge_tickets_ticket_ref_idx
  on public.weighbridge_tickets (ticket_ref) where ticket_ref is not null;

create or replace function public.wb_import_ticket(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plant uuid;
  v_ref text := nullif(btrim(p ->> 'ticket_ref'), '');
  v_rst integer := (p ->> 'rst')::integer;
  v_vehicle text := upper(btrim(coalesce(p ->> 'vehicle_no', '')));
  v_key text;
  v_gross numeric := nullif(p ->> 'gross_kg', '')::numeric;
  v_tare numeric := nullif(p ->> 'tare_kg', '')::numeric;
  v_at timestamptz := coalesce((p ->> 'weighed_at')::timestamptz, now());
  v_dir public.movement_direction := coalesce((p ->> 'direction')::public.movement_direction, 'inbound');
  t public.weighbridge_tickets;
  v_id uuid;
  v_new_gross numeric;
  v_new_tare numeric;
begin
  if v_rst is null or v_rst <= 0 then
    return jsonb_build_object('action', 'rejected', 'reason', 'rst must be a positive whole number');
  end if;
  v_key := regexp_replace(v_vehicle, '[^A-Z0-9]', '', 'g');
  if v_key = '' then
    return jsonb_build_object('action', 'rejected', 'reason', 'vehicle_no is required');
  end if;
  if v_gross is null and v_tare is null then
    return jsonb_build_object('action', 'rejected', 'reason', 'at least one of gross_kg / tare_kg is required');
  end if;
  if v_gross is not null and v_gross < 0 then
    return jsonb_build_object('action', 'rejected', 'reason', 'gross_kg cannot be negative');
  end if;
  if v_tare is not null and v_tare < 0 then
    return jsonb_build_object('action', 'rejected', 'reason', 'tare_kg cannot be negative');
  end if;

  select id into v_plant from public.plants
   where (not (p ? 'plant_code')) or code = p ->> 'plant_code'
   order by created_at limit 1;
  if v_plant is null then
    return jsonb_build_object('action', 'rejected', 'reason', 'no matching plant');
  end if;

  -- Same record again? Vendor reference first, then RST + vehicle inside the cycle.
  if v_ref is not null then
    select * into t from public.weighbridge_tickets where ticket_ref = v_ref;
  end if;
  if t.id is null then
    select * into t from public.weighbridge_tickets
     where plant_id = v_plant and rst = v_rst and vehicle_key = v_key
       and status not in ('cancelled', 'duplicate')
     order by created_at limit 1;
  end if;

  -- Not seen before: insert it and let the classify trigger judge it.
  if t.id is null then
    insert into public.weighbridge_tickets
      (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, ticket_ref,
       weighed_at, capture_method, source_payload)
    values
      (v_plant, v_rst, v_vehicle, v_dir, v_gross, v_tare, v_ref,
       v_at, 'import', p::text)
    returning id into v_id;
    select * into t from public.weighbridge_tickets where id = v_id;
    return jsonb_build_object('action', 'created', 'ticket_id', t.id, 'pid', t.pid,
                              'status', t.status, 'exception_reason', t.exception_reason);
  end if;

  if t.status in ('cancelled', 'duplicate') then
    return jsonb_build_object('action', 'skipped', 'ticket_id', t.id, 'pid', t.pid,
                              'reason', format('ticket is %s', t.status));
  end if;

  -- Known record. Only ever fill a weight that is still missing; a weight that
  -- disagrees with what is stored is reported, never silently overwritten.
  if t.gross_kg is not null and v_gross is not null and v_gross <> t.gross_kg then
    return jsonb_build_object('action', 'conflict', 'ticket_id', t.id, 'pid', t.pid,
                              'reason', format('gross already recorded as %s kg, feed says %s kg', t.gross_kg, v_gross));
  end if;
  if t.tare_kg is not null and v_tare is not null and v_tare <> t.tare_kg then
    return jsonb_build_object('action', 'conflict', 'ticket_id', t.id, 'pid', t.pid,
                              'reason', format('tare already recorded as %s kg, feed says %s kg', t.tare_kg, v_tare));
  end if;

  v_new_gross := coalesce(t.gross_kg, v_gross);
  v_new_tare := coalesce(t.tare_kg, v_tare);
  if v_new_gross is not distinct from t.gross_kg and v_new_tare is not distinct from t.tare_kg then
    return jsonb_build_object('action', 'unchanged', 'ticket_id', t.id, 'pid', t.pid, 'status', t.status);
  end if;
  if v_new_gross is not null and v_new_tare is not null and v_new_gross <= v_new_tare then
    return jsonb_build_object('action', 'conflict', 'ticket_id', t.id, 'pid', t.pid,
                              'reason', 'gross must be greater than tare');
  end if;

  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Second weighing from the weighbridge feed', true);
  update public.weighbridge_tickets
     set gross_kg = v_new_gross,
         tare_kg = v_new_tare,
         source_payload = p::text,
         ticket_ref = coalesce(ticket_ref, v_ref)
   where id = t.id;
  perform set_config('app.via_rpc', 'off', true);

  v_id := t.id;
  select * into t from public.weighbridge_tickets where id = v_id;
  return jsonb_build_object('action', 'completed', 'ticket_id', t.id, 'pid', t.pid,
                            'status', t.status, 'net_kg', t.net_kg);
end;
$$;

-- The poller runs as service_role. No browser session may call this.
revoke execute on function public.wb_import_ticket(jsonb) from public, anon, authenticated;


-- ====================================================================
-- 20261122000023_khad_and_net_weight.sql
-- ====================================================================
-- Khad rule and the weighbridge net weight (client, 22 Nov 2026).
--
-- TWO CORRECTIONS THE CLIENT ASKED FOR.
--
-- 1. The weighbridge net weight is never reduced.
--    Until now posting an unloading QC did:
--        accepted_kg = line share of ticket net - rejected share - moisture share
--    so RST 13 turned 3,000 kg into 2,775 kg (45 rejected bags) and then into
--    2,636.25 kg (moisture). Both subtractions are wrong.
--      * Rejected bags are counted ON TOP of the accepted ones: 600 accepted +
--        45 rejected = 645 bags on the truck. The rejected bags go back on the
--        lorry, so their weight was never part of the weighbridge net.
--      * Moisture is a money deduction on the purchase slip, not a weight.
--    From here, stock receives the full weighbridge share and the slip is
--    priced on the weighbridge net. rejected_kg and moisture_deduction_kg are
--    still recorded, for reporting only; they no longer change any weight.
--
-- 2. Khad is a percentage reading, entered the next morning.
--    It used to be a flat 1% of the amount. The real rule is a free band and a
--    point-for-point deduction above it:
--        up to 8%  -> nothing
--        9%        -> 1% of the amount
--        10%       -> 2%, and so on
--    i.e. deduction % = max(0, khad % - 8) x 1. Both numbers are settings.
--    The slip cannot be finalised until the khad reading is entered, which is
--    already enforced: the khad line stays 'pending' while khad_pct is null,
--    and finalize_purchase_slip() refuses a slip with pending lines.

-- ---------------------------------------------------------------------------
-- 1. Weights
-- ---------------------------------------------------------------------------
comment on column public.purchase_slips.net_kg is
  'Weight paid for. Always the weighbridge net; rejected bags and moisture never reduce it.';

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
  perform public.require_role('qc_head', 'admin');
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

-- ---------------------------------------------------------------------------
-- 2. Khad
-- ---------------------------------------------------------------------------
insert into public.calc_settings (key, value, description) values
  ('slip_khad_free_pct', 8, 'Purchase slip: khad up to this % passes with no deduction'),
  ('slip_khad_per_point', 1, 'Purchase slip: % of the amount deducted for each khad point above the free band')
on conflict (key) do nothing;

alter table public.purchase_slips add column if not exists khad_pct numeric(5, 2)
  check (khad_pct is null or khad_pct between 0 and 100);
comment on column public.purchase_slips.khad_pct is
  'Khad reading, entered the morning after unloading. The slip stays draft until it is filled in.';

-- 'khad' joins the list of calculated bases.
alter table public.purchase_deduction_types drop constraint if exists purchase_deduction_types_basis_check;
alter table public.purchase_deduction_types add constraint purchase_deduction_types_basis_check
  check (basis in ('percent', 'per_qtl', 'flat', 'moisture', 'dhalta', 'manual', 'brokerage', 'khad'));
alter table public.purchase_slip_lines drop constraint if exists purchase_slip_lines_basis_check;
alter table public.purchase_slip_lines add constraint purchase_slip_lines_basis_check
  check (basis in ('percent', 'per_qtl', 'flat', 'moisture', 'dhalta', 'manual', 'brokerage', 'khad'));

update public.purchase_deduction_types
set basis = 'khad', value = null, entered_later = true
where code = 'khad';

-- Deduction % for a khad reading. Mirrors slipKhadPct() in src/lib/slips.ts.
create or replace function public.slip_khad_pct(p_khad numeric, p_params jsonb)
returns numeric language sql immutable as $$
  select case
    when p_khad is null then null
    else round(greatest(0, p_khad - coalesce((p_params ->> 'khad_free_pct')::numeric, 8))
               * coalesce((p_params ->> 'khad_per_point')::numeric, 1), 3)
  end;
$$;

create or replace function public.slip_params_now()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'moisture_pass_pct', public.calc_setting('slip_moisture_pass_pct', 16),
    'moisture_progressive', public.calc_setting('slip_moisture_progressive', 1),
    'khad_free_pct', public.calc_setting('slip_khad_free_pct', 8),
    'khad_per_point', public.calc_setting('slip_khad_per_point', 1),
    'moisture_slabs', coalesce((select jsonb_agg(jsonb_build_object('upto', upto_pct, 'per_point', per_point) order by upto_pct nulls last)
                                from public.moisture_slabs), '[]'),
    'types', coalesce((select jsonb_object_agg(code, jsonb_build_object('value', value, 'alt_value', alt_value))
                       from public.purchase_deduction_types), '{}'));
$$;

create or replace function public.slip_line_rate(s public.purchase_slips, p_code text, p_basis text, p_current numeric)
returns numeric language plpgsql stable security definer set search_path = public as $$
declare
  t jsonb := s.params -> 'types' -> p_code;
begin
  if p_basis = 'moisture' then
    return public.slip_moisture_pct(s.moisture_pct, s.params);
  elsif p_basis = 'khad' then
    -- null while the reading is missing, which keeps the line pending.
    return public.slip_khad_pct(s.khad_pct, s.params);
  elsif p_basis = 'dhalta' then
    if s.bag_status is null then return null; end if;
    return case when s.bag_status = 'returned' then (t ->> 'alt_value')::numeric else (t ->> 'value')::numeric end;
  elsif p_code = 'cash_discount' and t is not null then
    return case when s.early_payment and t ->> 'alt_value' is not null then (t ->> 'alt_value')::numeric else (t ->> 'value')::numeric end;
  end if;
  return p_current;
end;
$$;

-- 'khad' is a percentage of the amount, like moisture and dhalta, so slip_recalc
-- has to know about it or the line keeps a rate with a zero amount.
create or replace function public.slip_recalc(p_slip uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  s public.purchase_slips;
  v_amount numeric;
  v_q numeric;
  v_prev text := coalesce(current_setting('app.via_rpc', true), 'off');
begin
  select * into s from public.purchase_slips where id = p_slip for update;
  v_q := s.net_kg / 100;
  v_amount := round(v_q * coalesce(s.rate_per_qtl, 0));
  perform set_config('app.via_rpc', 'on', true);
  update public.purchase_slip_lines l
  set amount = case
      when l.manual_amount or l.basis = 'manual' then l.amount
      when l.rate is null then 0
      when l.basis in ('percent', 'moisture', 'dhalta', 'khad') then round(v_amount * l.rate / 100)
      when l.basis in ('per_qtl', 'brokerage') then round(v_q * l.rate)
      when l.basis = 'flat' then round(l.rate)
      else 0 end
  where l.slip_id = p_slip;
  update public.purchase_slips
  set amount = v_amount,
      total_deductions = coalesce((select sum(amount) from public.purchase_slip_lines where slip_id = p_slip), 0),
      net_payable = v_amount - coalesce((select sum(amount) from public.purchase_slip_lines where slip_id = p_slip), 0)
  where id = p_slip;
  perform set_config('app.via_rpc', v_prev, true);
end;
$$;
revoke execute on function public.slip_recalc(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Slip build: weighbridge net, and khad pending until the reading arrives
-- ---------------------------------------------------------------------------
create or replace function public.create_purchase_slip(p_qc uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  q public.qc_inbound;
  t public.weighbridge_tickets;
  s public.purchase_slips;
  v_id uuid;
  v_params jsonb := public.slip_params_now();
  v_broker_rate numeric;
  d record;
  v_rate numeric;
  v_prev text := coalesce(current_setting('app.via_rpc', true), 'off');
begin
  select id into v_id from public.purchase_slips where qc_id = p_qc and status <> 'cancelled';
  if v_id is not null then return v_id; end if;
  select * into q from public.qc_inbound where id = p_qc;
  if not found or q.status <> 'posted' then raise exception 'Only posted unloading QC gets a purchase slip.'; end if;
  select * into t from public.weighbridge_tickets where id = q.ticket_id;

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

  select nullif(commission_per_qtl, 0) into v_broker_rate from public.brokers where id = s.broker_id;

  for d in select * from public.purchase_deduction_types where active order by sort_order, code loop
    continue when d.basis = 'brokerage' and s.broker_id is null;
    v_rate := case
      when d.basis = 'brokerage' then coalesce(v_broker_rate, d.value)
      when d.basis = 'manual' then null
      else public.slip_line_rate(s, d.code, d.basis, d.value) end;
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

-- ---------------------------------------------------------------------------
-- 4. Entering the khad reading
-- ---------------------------------------------------------------------------
-- khad_pct joins the header keys of update_purchase_slip(). Setting it fills the
-- khad line's rate and clears its 'pending' flag, which is what unlocks finalising.
create or replace function public.set_slip_khad(p_slip uuid, p_khad numeric, p_reason text default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  s public.purchase_slips;
  d public.purchase_deduction_types;
begin
  select * into d from public.purchase_deduction_types where code = 'khad';
  -- Same rule as any deduction entered later: the accountant / admin always,
  -- plus whichever roles the khad type names (management, weighbridge operator).
  if not (public.can_edit_accounts() or coalesce(d.entered_later and public.current_app_role() = any (d.entry_roles), false)) then
    raise exception 'PERMISSION_DENIED: your role cannot enter the khad reading' using errcode = '42501';
  end if;
  if p_khad is null then raise exception 'Enter the khad reading (0 if there is none).'; end if;
  if p_khad < 0 or p_khad > 100 then raise exception 'Khad must be between 0 and 100%%.'; end if;
  select * into s from public.purchase_slips where id = p_slip for update;
  if not found then raise exception 'Slip not found'; end if;
  if s.status = 'cancelled' then raise exception '% is cancelled.', s.slip_no; end if;
  if s.status = 'paid' then raise exception '% is paid. Cancel its payment first.', s.slip_no; end if;
  if s.status <> 'draft' and not public.can_edit_accounts() then
    raise exception '% is already %. Ask the accountant to change it.', s.slip_no, s.status;
  end if;
  if s.status <> 'draft' and nullif(btrim(p_reason), '') is null then
    raise exception 'Give a reason for changing the khad on % (it is already %).', s.slip_no, s.status;
  end if;

  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', coalesce(nullif(btrim(p_reason), ''), 'Khad entered'), true);
  update public.purchase_slips
  set khad_pct = p_khad,
      revision = case when status = 'draft' then revision else revision + 1 end
  where id = p_slip
  returning * into s;

  update public.purchase_slip_lines
  set rate = public.slip_khad_pct(s.khad_pct, s.params),
      pending = false,
      entered_by = auth.uid(),
      entered_at = now()
  where slip_id = p_slip and basis = 'khad';

  perform public.slip_recalc(p_slip);
  perform set_config('app.via_rpc', 'off', true);
end;
$$;
revoke execute on function public.set_slip_khad(uuid, numeric, text) from anon;

-- Khad has its own entry point now, so the reading is always stored on the slip
-- and the 8% free band is always applied. A rate typed straight onto the line
-- would skip both.
create or replace function public.enter_slip_deduction(p_line uuid, p_rate numeric, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  l public.purchase_slip_lines;
  s public.purchase_slips;
  d public.purchase_deduction_types;
begin
  select * into l from public.purchase_slip_lines where id = p_line;
  if not found then raise exception 'Deduction line not found'; end if;
  if l.basis = 'khad' then
    raise exception 'Enter the khad reading on the slip, not a rate on this khad line.';
  end if;
  select * into s from public.purchase_slips where id = l.slip_id for update;
  select * into d from public.purchase_deduction_types where code = l.code;
  if not (public.can_edit_accounts() or coalesce(d.entered_later and public.current_app_role() = any (d.entry_roles), false)) then
    raise exception 'PERMISSION_DENIED: your role cannot enter %', l.label using errcode = '42501';
  end if;
  if s.status = 'cancelled' then raise exception '% is cancelled.', s.slip_no; end if;
  if s.status = 'paid' then raise exception '% is paid. Cancel its payment first.', s.slip_no; end if;
  if s.status <> 'draft' and not public.can_edit_accounts() then
    raise exception '% is already %. Ask the accountant to change it.', s.slip_no, s.status;
  end if;
  if p_rate is null or p_rate < 0 then raise exception 'Enter the % value (0 if none).', l.label; end if;
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', l.label || ' entered', true);
  update public.purchase_slip_lines
  set rate = p_rate, pending = false, note = coalesce(nullif(btrim(p_note), ''), note), entered_by = auth.uid(), entered_at = now()
  where id = p_line;
  if s.status <> 'draft' then
    update public.purchase_slips set revision = revision + 1 where id = s.id;
  end if;
  perform public.slip_recalc(s.id);
  perform set_config('app.via_rpc', 'off', true);
end;
$$;
revoke execute on function public.enter_slip_deduction(uuid, numeric, text) from anon;


-- ====================================================================
-- 20261122000024_sales_qc_entry.sql
-- ====================================================================
-- Sales entry by QC (client, 22 Nov 2026).
--
-- The loading QC man works on a phone at the loading point. He picks the sauda
-- (SO), which fills in the customer and the variety, records the driver's
-- number, the border, the grain readings taken on the spot (moisture, broken,
-- kett, length) and the loading weight, then sends the loading details to the
-- mill's WhatsApp group.
--
-- The loading weight is what was actually loaded, counted from the bags. It is
-- deliberately NOT the weighbridge net: the two are compared afterwards and a
-- difference beyond the tolerance (dispatch_weight_tolerance_pct) is a warning.

-- The loading details name the broker, and a sales order had no broker field
-- (only purchase orders did). Nullable: a direct sale has no broker.
alter table public.sales_orders add column if not exists broker_id uuid references public.brokers (id);

alter table public.qc_outbound add column if not exists border text;
alter table public.qc_outbound add column if not exists loading_weight_kg numeric(14, 2)
  check (loading_weight_kg is null or loading_weight_kg >= 0);
comment on column public.qc_outbound.loading_weight_kg is
  'Weight actually loaded, from the bags. Compared with the weighbridge net; never replaces it.';
comment on column public.qc_outbound.border is
  'Border / checkpost the lorry leaves by, as told to the QC man at loading.';

-- Readings taken at the loading point, per variety on the lorry.
alter table public.qc_outbound_lines add column if not exists moisture_pct numeric(5, 2)
  check (moisture_pct is null or moisture_pct between 0 and 60);
alter table public.qc_outbound_lines add column if not exists broken_pct numeric(5, 2)
  check (broken_pct is null or broken_pct between 0 and 100);
alter table public.qc_outbound_lines add column if not exists kett_value numeric(6, 2)
  check (kett_value is null or kett_value >= 0);
alter table public.qc_outbound_lines add column if not exists length_mm numeric(6, 2)
  check (length_mm is null or length_mm >= 0);
comment on column public.qc_outbound_lines.kett_value is 'Kett meter reading (whiteness / milling degree).';
comment on column public.qc_outbound_lines.length_mm is 'Average grain length in millimetres.';

-- Where the loading details go: MILL_GROUP_PHONE on the server. A WhatsApp group
-- cannot be messaged by the Cloud API, so the app opens the message ready to
-- send against that number, and the QC man forwards it into the mill group.

-- ---------------------------------------------------------------------------
-- Finding the lorry to load
-- ---------------------------------------------------------------------------
-- Mirrors purchase_qc_search for the outbound side. An outbound lorry is
-- weighed tare first and comes back for its gross after loading, so a ticket
-- with only one weight is normal and must still be findable.
create or replace function public.sales_qc_search(p_query text)
returns table (ticket_id uuid, rst integer, vehicle_no text, vehicle_type text, gross_kg numeric, tare_kg numeric, net_kg numeric,
               weighed_at timestamptz, ticket_status text, qc_id uuid, qc_status text, so_no text, party text)
language sql stable security definer set search_path = public as $$
  with q as (select upper(regexp_replace(coalesce(p_query, ''), '\s', '', 'g')) as k)
  select t.id, t.rst, t.vehicle_no, t.vehicle_type, t.gross_kg, t.tare_kg, t.net_kg, t.weighed_at, t.status::text,
         qo.id, qo.status::text,
         (select so.so_no from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
          join public.sales_orders so on so.id = sl.so_id where l.qc_id = qo.id order by l.line_no limit 1),
         (select p.name from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
          join public.sales_orders so on so.id = sl.so_id join public.parties p on p.id = so.customer_id
          where l.qc_id = qo.id order by l.line_no limit 1)
  from public.weighbridge_tickets t
  cross join q
  left join public.qc_outbound qo on qo.ticket_id = t.id and qo.status in ('draft', 'submitted', 'posted')
  where public.has_role('admin', 'qc_loading', 'qc_head')
    and t.direction = 'outbound'
    and t.status in ('awaiting_qc', 'qc_in_progress', 'submitted', 'posted')
    and t.weighed_at > now() - interval '45 days'
    and (q.k = ''
         or t.rst::text = q.k
         or t.vehicle_key like '%' || q.k || '%'
         or (t.status in ('awaiting_qc', 'qc_in_progress')
             and exists (select 1 from public.sales_orders so where so.status = 'open' and (upper(so.so_no) = q.k or upper(so.so_no) = 'SO-' || q.k))))
  order by (t.status in ('awaiting_qc', 'qc_in_progress')) desc, t.weighed_at desc
  limit 30;
$$;
revoke execute on function public.sales_qc_search(text) from anon;

-- ---------------------------------------------------------------------------
-- The loading details, assembled in the database so the phone, the desktop and
-- any later automatic send all read exactly the same text.
-- ---------------------------------------------------------------------------
create or replace function public.dispatch_loading_details(p_qc uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'qc_id', q.id,
    'dispatch_no', q.dispatch_no,
    'rst', t.rst,
    'vehicle_no', t.vehicle_no,
    'vehicle_type', t.vehicle_type,
    'driver_name', q.driver_name,
    'driver_phone', q.driver_phone,
    'border', q.border,
    'location', lo.name,
    'loading_weight_kg', q.loading_weight_kg,
    'ticket_net_kg', t.net_kg,
    'party', (select p.name from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
              join public.sales_orders so on so.id = sl.so_id join public.parties p on p.id = so.customer_id
              where l.qc_id = q.id order by l.line_no limit 1),
    'broker', (select b.name from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
               join public.sales_orders so on so.id = sl.so_id join public.brokers b on b.id = so.broker_id
               where l.qc_id = q.id order by l.line_no limit 1),
    'so_no', (select so.so_no from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
              join public.sales_orders so on so.id = sl.so_id where l.qc_id = q.id order by l.line_no limit 1),
    'bags_total', coalesce((select sum(bags) from public.qc_outbound_lines where qc_id = q.id), 0),
    'lines', coalesce((select jsonb_agg(jsonb_build_object(
                          'variety', v.name, 'bags', l.bags, 'bag_weight_kg', l.bag_weight_kg, 'qty_kg', l.qty_kg,
                          'moisture_pct', l.moisture_pct, 'broken_pct', l.broken_pct,
                          'kett_value', l.kett_value, 'length_mm', l.length_mm) order by l.line_no)
                       from public.qc_outbound_lines l join public.varieties v on v.id = l.variety_id
                       where l.qc_id = q.id), '[]'))
  from public.qc_outbound q
  join public.weighbridge_tickets t on t.id = q.ticket_id
  left join public.locations lo on lo.id = q.location_id
  where q.id = p_qc;
$$;
revoke execute on function public.dispatch_loading_details(uuid) from anon;


-- ====================================================================
-- 20261122000025_ticket_party.sql
-- ====================================================================
-- Sauda, party and broker move to the weighbridge (client, 22 Nov 2026).
--
-- The QC man at the unloading point records quality: variety, moisture, bags,
-- claim, location. He is not the one who knows which sauda the truck came
-- against, so the party, the broker and the sauda are now captured with the
-- weighbridge ticket and carried into the QC entry from there.
--
-- Without this the purchase flow is stuck: submit_qc_inbound() requires a
-- supplier on the QC record, and since the party selector left the QC form
-- nothing was setting it.

alter table public.weighbridge_tickets add column if not exists party_id uuid references public.parties (id);
alter table public.weighbridge_tickets add column if not exists broker_id uuid references public.brokers (id);
alter table public.weighbridge_tickets add column if not exists po_line_id uuid references public.po_lines (id);
comment on column public.weighbridge_tickets.party_id is
  'Supplier (inbound) or customer (outbound), entered by the weighbridge operator.';
comment on column public.weighbridge_tickets.po_line_id is
  'The sauda line this truck came against. Carries the rate into the purchase slip.';

-- ---------------------------------------------------------------------------
-- Correcting a ticket after capture
-- ---------------------------------------------------------------------------
-- Direct updates are blocked by wb_ticket_guard, so the weighbridge operator
-- needs a way in. Only while the truck has not been posted — after that the QC
-- and the slip are built from these values and a change has to go through them.
create or replace function public.set_ticket_parties(p_ticket uuid, p_party uuid, p_broker uuid, p_po_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  perform public.require_role('weighbridge_operator', 'admin', 'management');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status in ('posted', 'cancelled', 'duplicate') then
    raise exception 'Ticket % is %; the party cannot be changed here.', t.pid, t.status;
  end if;
  if p_po_line is not null and p_party is null then
    raise exception 'Choose the party as well as the sauda.';
  end if;

  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Party / broker / sauda set at the weighbridge', true);
  update public.weighbridge_tickets
     set party_id = p_party, broker_id = p_broker, po_line_id = p_po_line
   where id = p_ticket;
  perform set_config('app.via_rpc', 'off', true);

  -- A QC entry already open on this truck follows the ticket.
  update public.qc_inbound
     set supplier_id = p_party, broker_id = p_broker
   where ticket_id = p_ticket and status = 'draft';
end;
$$;
revoke execute on function public.set_ticket_parties(uuid, uuid, uuid, uuid) from anon;

-- ---------------------------------------------------------------------------
-- Starting the QC: take the party and broker from the ticket
-- ---------------------------------------------------------------------------
create or replace function public.start_qc_inbound(p_ticket uuid)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  t public.weighbridge_tickets;
  v_existing uuid;
  v_prev public.qc_inbound;
  v_id uuid;
begin
  perform public.require_role('qc_unloading', 'qc_head', 'admin');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.direction <> 'inbound' then raise exception 'This ticket is an outbound movement'; end if;

  select id into v_existing from public.qc_inbound
  where ticket_id = p_ticket and status in ('draft', 'submitted', 'posted');
  if v_existing is not null then
    return v_existing;
  end if;

  if t.status not in ('awaiting_qc', 'qc_in_progress') then
    raise exception 'Ticket % is % and cannot start QC', t.pid, t.status;
  end if;

  select * into v_prev from public.qc_inbound
  where ticket_id = p_ticket and status = 'reversed'
  order by reversed_at desc limit 1;

  perform set_config('app.via_rpc', 'on', true);
  -- The party and broker come from the weighbridge ticket; a correction of a
  -- reversed entry keeps what that entry had.
  insert into public.qc_inbound (ticket_id, plant_id, supplier_id, broker_id, location_id, notes, qc_user, amends_id)
  values (p_ticket, t.plant_id,
          coalesce(v_prev.supplier_id, t.party_id),
          coalesce(v_prev.broker_id, t.broker_id),
          v_prev.location_id, v_prev.notes, auth.uid(), v_prev.id)
  returning id into v_id;

  if v_prev.id is not null then
    insert into public.qc_inbound_lines (qc_id, line_no, variety_id, po_line_id, moisture_pct, sacks_received, returned_sacks, rejected_bags)
    select v_id, line_no, variety_id, po_line_id, moisture_pct, sacks_received, returned_sacks, rejected_bags
    from public.qc_inbound_lines where qc_id = v_prev.id;
  end if;

  perform public.set_ticket_status(p_ticket, 'qc_in_progress');
  perform set_config('app.via_rpc', 'off', true);
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- The phone needs the ticket's sauda and party in its search results
-- ---------------------------------------------------------------------------
drop function if exists public.purchase_qc_search(text);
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
    and (q.k = ''
         or t.rst::text = q.k
         or t.vehicle_key like '%' || q.k || '%'
         or (t.status in ('awaiting_qc', 'qc_in_progress')
             and exists (select 1 from public.purchase_orders po where po.status = 'open' and (upper(po.po_no) = q.k or upper(po.po_no) = 'PO-' || q.k))))
  order by (t.status in ('awaiting_qc', 'qc_in_progress')) desc, t.weighed_at desc
  limit 30;
$$;
revoke execute on function public.purchase_qc_search(text) from anon;


-- =====================================================================
-- Check, then commit.
-- =====================================================================
select 'wb_import_ticket'       as object, count(*) from pg_proc where proname = 'wb_import_ticket'
union all select 'slip_khad_pct',          count(*) from pg_proc where proname = 'slip_khad_pct'
union all select 'set_slip_khad',          count(*) from pg_proc where proname = 'set_slip_khad'
union all select 'sales_qc_search',        count(*) from pg_proc where proname = 'sales_qc_search'
union all select 'set_ticket_parties',     count(*) from pg_proc where proname = 'set_ticket_parties'
union all select 'slips.khad_pct',         count(*) from information_schema.columns where table_name = 'purchase_slips' and column_name = 'khad_pct'
union all select 'tickets.party_id',       count(*) from information_schema.columns where table_name = 'weighbridge_tickets' and column_name = 'party_id'
union all select 'qc_outbound.border',     count(*) from information_schema.columns where table_name = 'qc_outbound' and column_name = 'border'
union all select 'sales_orders.broker_id', count(*) from information_schema.columns where table_name = 'sales_orders' and column_name = 'broker_id'
order by 1;

-- Every count above should be 1.
commit;
-- rollback;   -- use this instead if anything looks wrong
