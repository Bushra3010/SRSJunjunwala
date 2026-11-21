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
