-- Claim per quintal or total, and slip parameters per variety (client, 30 Nov 2026).
--
-- 1. Additional claim at QC: either Rs per quintal (e.g. 200/q, "discolour") or a total
--    amount (e.g. Rs 5,000) with the reason. Per quintal is charged on the slip's net weight.
-- 2. Slip parameters per variety: each paddy variety may have its own moisture rule and bands,
--    khad rule and deduction rates. Anything not set for a variety uses the default.
--    The slip keeps the merged parameters it was built with, as before.

-- ---------------------------------------------------------------------------
-- 1. Claim basis on the QC entry
-- ---------------------------------------------------------------------------
alter table public.qc_inbound add column if not exists claim_basis text not null default 'total'
  check (claim_basis in ('total', 'per_qtl'));
alter table public.qc_inbound add column if not exists claim_rate numeric(12, 2) check (claim_rate is null or claim_rate >= 0);

-- ---------------------------------------------------------------------------
-- 2. Parameters per variety
-- ---------------------------------------------------------------------------
-- params holds only what differs from the default, in the same shape as the slip snapshot:
--   {"moisture_pass_pct": 15, "moisture_slabs": [{"upto": 20, "per_point": 1}, ...],
--    "khad_free_pct": 7, "types": {"cash_discount": {"value": 2, "alt_value": 2.5}, ...}}
create table if not exists public.variety_slip_params (
  variety_id uuid primary key references public.varieties (id) on delete cascade,
  params jsonb not null default '{}' check (jsonb_typeof(params) = 'object'),
  updated_by uuid default auth.uid(),
  updated_at timestamptz not null default now()
);
alter table public.variety_slip_params enable row level security;
create policy variety_slip_params_read on public.variety_slip_params for select to authenticated using (public.is_active_user());
create policy variety_slip_params_admin on public.variety_slip_params for all to authenticated
  using (public.has_role('admin')) with check (public.has_role('admin'));
create trigger variety_slip_params_touch before update on public.variety_slip_params
  for each row execute function public.touch_updated_at();

create or replace function public.audit_variety_slip_params()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.audit_log (table_name, record_id, pid, action, old_data, new_data, reason)
  values ('variety_slip_params', coalesce(new.variety_id, old.variety_id), null, lower(tg_op),
          case when tg_op <> 'INSERT' then to_jsonb(old) end, case when tg_op <> 'DELETE' then to_jsonb(new) end,
          nullif(current_setting('app.reason', true), ''));
  return coalesce(new, old);
end;
$$;
create trigger audit_variety_slip_params after insert or update or delete on public.variety_slip_params
  for each row execute function public.audit_variety_slip_params();

-- Default parameters with the variety's own on top. Deduction types merge per type, so a
-- variety can change one rate and keep the rest.
create or replace function public.slip_params_for(p_variety uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  with b as (select public.slip_params_now() as base),
       o as (select coalesce((select params from public.variety_slip_params where variety_id = p_variety), '{}'::jsonb) as ov)
  select b.base || (o.ov - 'types')
         || jsonb_build_object('types', coalesce((
              select jsonb_object_agg(k, coalesce(b.base -> 'types' -> k, '{}') || coalesce(o.ov -> 'types' -> k, '{}'))
              from (select jsonb_object_keys(coalesce(b.base -> 'types', '{}')) as k
                    union select jsonb_object_keys(coalesce(o.ov -> 'types', '{}'))) x), '{}'))
         || case when o.ov <> '{}'::jsonb then jsonb_build_object('variety_id', p_variety) else '{}'::jsonb end
  from b, o;
$$;

-- ---------------------------------------------------------------------------
-- 3. The slip uses the variety's parameters and the claim basis
-- ---------------------------------------------------------------------------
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

  select nullif(commission_per_qtl, 0) into v_broker_rate from public.brokers where id = s.broker_id;

  for d in select * from public.purchase_deduction_types where active order by sort_order, code loop
    continue when d.basis = 'brokerage' and s.broker_id is null;
    -- The variety's own value when it has one, else the default.
    v_type_value := coalesce((v_params -> 'types' -> d.code ->> 'value')::numeric, d.value);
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
