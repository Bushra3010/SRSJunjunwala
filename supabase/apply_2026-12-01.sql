-- Migrations 20261201000032..036, applied in order. Run once in the Supabase SQL Editor.
begin;

-- ==== 20261201000032_weighbridge_party_name.sql
-- Party name at the weighbridge (client, 1 Dec 2026).
--
-- A broker often books a sauda as a quantity and a rate only; the party is known when the
-- truck arrives. On Assign sauda the weighbridge operator may type the party after picking
-- the PO (optional). A name already in the masters is reused (case and spaces ignored);
-- a new name is added as a supplier.

create or replace function public.weighbridge_party(p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_name text := regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g');
  v_id uuid;
begin
  perform public.require_role('weighbridge_operator', 'admin', 'management');
  if v_name = '' then return null; end if;
  if length(v_name) > 120 then raise exception 'The party name is too long.'; end if;

  select id into v_id from public.parties
   where lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = lower(v_name)
   order by active desc, created_at
   limit 1;
  if v_id is not null then
    -- A customer who now also sells to us becomes both.
    update public.parties set kind = 'both' where id = v_id and kind = 'customer';
    return v_id;
  end if;

  insert into public.parties (name, kind) values (v_name, 'supplier') returning id into v_id;
  return v_id;
end;
$$;
revoke execute on function public.weighbridge_party(text) from public, anon;
grant execute on function public.weighbridge_party(text) to authenticated;

-- ==== 20261201000033_qc_voice_notes.sql
-- Voice notes on purchase QC (client, 1 Dec 2026).
--
-- The purchase QC man can leave a short voice note on a truck when he is unsure what to do
-- with a deduction (e.g. a claim). The accountant listens to it on the purchase slip.
-- The audio sits in the private storage bucket "qc-voice"; the server uploads and serves it
-- (signed links) after checking the person's role. This table holds one row per note.

create table if not exists public.qc_voice_notes (
  id uuid primary key default gen_random_uuid(),
  qc_id uuid not null references public.qc_inbound (id) on delete cascade,
  storage_path text not null unique,
  mime_type text not null,
  size_bytes integer not null check (size_bytes > 0 and size_bytes <= 5242880),
  duration_s numeric(6, 1) check (duration_s is null or duration_s >= 0),
  created_by uuid not null default auth.uid() references public.profiles (id),
  by_name text,
  created_at timestamptz not null default now()
);
create index if not exists qc_voice_notes_qc_idx on public.qc_voice_notes (qc_id, created_at);

alter table public.qc_voice_notes enable row level security;

-- Who records: the purchase QC man, the QC head, the admin.
create or replace function public.can_record_qc_voice()
returns boolean language sql stable security definer set search_path = public
as $$ select public.has_role('admin', 'qc_unloading', 'qc_head'); $$;

-- Who listens: QC staff and everyone who can open purchase slips.
create or replace function public.can_hear_qc_voice()
returns boolean language sql stable security definer set search_path = public
as $$ select public.can_record_qc_voice() or public.has_role('management') or public.can_view_slips(); $$;

revoke execute on function public.can_record_qc_voice() from public, anon;
revoke execute on function public.can_hear_qc_voice() from public, anon;
grant execute on function public.can_record_qc_voice() to authenticated;
grant execute on function public.can_hear_qc_voice() to authenticated;

drop policy if exists qc_voice_read on public.qc_voice_notes;
create policy qc_voice_read on public.qc_voice_notes for select to authenticated using (public.can_hear_qc_voice());
drop policy if exists qc_voice_insert on public.qc_voice_notes;
create policy qc_voice_insert on public.qc_voice_notes for insert to authenticated
  with check (public.can_record_qc_voice() and created_by = auth.uid());
-- A person may remove their own note; the admin may remove any.
drop policy if exists qc_voice_delete on public.qc_voice_notes;
create policy qc_voice_delete on public.qc_voice_notes for delete to authenticated
  using (created_by = auth.uid() or public.has_role('admin'));

-- The private bucket (only on Supabase; the local test database has no storage schema).
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    execute $q$
      insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      values ('qc-voice', 'qc-voice', false, 5242880,
              array['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/aac', 'audio/wav', 'audio/x-m4a'])
      on conflict (id) do nothing
    $q$;
  end if;
end;
$$;

-- ==== 20261201000034_wb_direction_from_weights.sql
-- Weighbridge API: a loading truck sent as purchase (client, 1 Dec 2026).
--
-- The weighbridge software sent a sales truck (empty in, loaded out) as "inbound" with the
-- empty weight as gross_kg, so the second (loaded) weight was refused as a tare heavier
-- than the gross. Now the second weighing decides: heavier = loading, lighter = unloading.
-- The ticket's direction and weights are turned around (only before QC has started) and the
-- reply carries a warning for the vendor.

create or replace function public.wb_api_update_ticket(p_key_hash text, p_ref text, p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  d public.weighbridge_devices := public.wb_api_device(p_key_hash);
  t public.weighbridge_tickets := public.wb_api_find(d, p_ref);
  v_second numeric;
  v_gross numeric;
  v_tare numeric;
  v_new_gross numeric;
  v_new_tare numeric;
  v_flip public.movement_direction;
begin
  begin
    v_second := nullif(p ->> 'second_weight_kg', '')::numeric;
    v_gross := nullif(p ->> 'gross_kg', '')::numeric;
    v_tare := nullif(p ->> 'tare_kg', '')::numeric;
  exception when others then
    raise exception 'VALIDATION: weights must be numbers';
  end;
  if v_second is null and v_gross is null and v_tare is null then
    raise exception 'VALIDATION: send second_weight_kg (or gross_kg / tare_kg)';
  end if;
  if coalesce(v_second, 0) < 0 or coalesce(v_gross, 0) < 0 or coalesce(v_tare, 0) < 0 then
    raise exception 'VALIDATION: weights cannot be negative';
  end if;
  if t.status in ('cancelled', 'duplicate') then
    raise exception 'CONFLICT: ticket % (RST %) is %', t.pid, t.rst, t.status;
  end if;

  if v_second is not null then
    -- The truck itself tells the direction: heavier at the second weighing = it was loaded
    -- (sales), lighter = it was unloaded (purchase). If the machine sent the first weight
    -- the wrong way round, the ticket is turned around instead of refusing the truck.
    if t.gross_kg is not null and t.tare_kg is null and v_gross is null and v_tare is null and v_second > t.gross_kg then
      v_flip := 'outbound';
    elsif t.tare_kg is not null and t.gross_kg is null and v_gross is null and v_tare is null and v_second < t.tare_kg then
      v_flip := 'inbound';
    end if;
  end if;
  if v_flip is not null then
    if exists (select 1 from public.qc_inbound where ticket_id = t.id) or exists (select 1 from public.qc_outbound where ticket_id = t.id) then
      raise exception 'CONFLICT: the second weight (% kg) shows this truck is %, but QC has already started on it as %. Correct it in the ERP.',
        v_second, case when v_flip = 'outbound' then 'loading (sales)' else 'unloading (purchase)' end, t.direction;
    end if;
    perform set_config('app.via_rpc', 'on', true);
    perform set_config('app.reason', format('Second weighing from %s: truck was %s, first weight moved to %s and direction set to %s',
      d.name, case when v_flip = 'outbound' then 'loaded' else 'unloaded' end, case when v_flip = 'outbound' then 'tare' else 'gross' end, v_flip), true);
    update public.weighbridge_tickets
    set direction = v_flip,
        gross_kg = case when v_flip = 'outbound' then v_second else t.tare_kg end,
        tare_kg = case when v_flip = 'outbound' then t.gross_kg else v_second end,
        -- A sauda picked for the other direction no longer fits.
        po_line_id = null, party_id = null, broker_id = null,
        vehicle_type = coalesce(vehicle_type, nullif(btrim(p ->> 'vehicle_type'), ''))
    where id = t.id
    returning * into t;
    perform set_config('app.via_rpc', 'off', true);
    return jsonb_build_object('result', 'completed', 'ticket', public.wb_api_ticket_json(t),
      'warning', format('direction was corrected to %s: the truck was %s. Send direction "%s" with the first weight next time.',
        v_flip, case when v_flip = 'outbound' then 'heavier at the second weighing (loaded)' else 'lighter at the second weighing (unloaded)' end, v_flip));
  end if;

  if v_second is not null then
    if t.gross_kg is null and t.tare_kg is not null then v_gross := coalesce(v_gross, v_second);
    elsif t.tare_kg is null and t.gross_kg is not null then v_tare := coalesce(v_tare, v_second);
    elsif t.gross_kg is not null and t.tare_kg is not null then
      if v_second not in (t.gross_kg, t.tare_kg) then
        raise exception 'CONFLICT: both weights are already recorded (gross % kg, tare % kg)', t.gross_kg, t.tare_kg;
      end if;
    end if;
  end if;
  if t.gross_kg is not null and v_gross is not null and v_gross <> t.gross_kg then
    raise exception 'CONFLICT: gross is already % kg; correct it in the ERP, not from the machine', t.gross_kg;
  end if;
  if t.tare_kg is not null and v_tare is not null and v_tare <> t.tare_kg then
    raise exception 'CONFLICT: tare is already % kg; correct it in the ERP, not from the machine', t.tare_kg;
  end if;

  v_new_gross := coalesce(t.gross_kg, v_gross);
  v_new_tare := coalesce(t.tare_kg, v_tare);
  if v_new_gross is not distinct from t.gross_kg and v_new_tare is not distinct from t.tare_kg then
    return jsonb_build_object('result', 'unchanged', 'ticket', public.wb_api_ticket_json(t));
  end if;
  if v_new_gross is not null and v_new_tare is not null and v_new_gross <= v_new_tare then
    raise exception 'VALIDATION: gross (% kg) must be greater than tare (% kg)', v_new_gross, v_new_tare;
  end if;

  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Second weighing from weighbridge machine ' || d.name, true);
  update public.weighbridge_tickets
  set gross_kg = v_new_gross, tare_kg = v_new_tare,
      vehicle_type = coalesce(vehicle_type, nullif(btrim(p ->> 'vehicle_type'), ''))
  where id = t.id
  returning * into t;
  perform set_config('app.via_rpc', 'off', true);
  return jsonb_build_object('result', 'completed', 'ticket', public.wb_api_ticket_json(t));
end;
$$;

-- ==== 20261201000035_wb_receiving_details.sql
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

-- ==== 20261201000036_unloading_dashboard.sql
-- Dashboard: trucks weighed / unloaded, net weight unloaded and paddy in the unloading area
-- (client, 1 Dec 2026).
--
-- * Trucks weighed: purchase (inbound) tickets, not cancelled or duplicate, by weighing time.
-- * Trucks unloaded: purchase QC posted (the truck is unloaded and weighed out).
-- * Net weight unloaded: the weighbridge net of those trucks, split by variety (QC lines)
--   and the godown the QC put it in. Today (India time) and in total.
-- * Paddy in the unloading area: on-hand stock now at yard and raw-store locations.

create or replace function public.unloading_dashboard()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  perform public.require_role('admin', 'management', 'qc_head', 'weighbridge_operator', 'commercial', 'qc_unloading');
  return jsonb_build_object(
    'today', v_today,
    'trucks_weighed', (
      select jsonb_build_object(
        'today', count(*) filter (where (t.weighed_at at time zone 'Asia/Kolkata')::date = v_today),
        'total', count(*))
      from public.weighbridge_tickets t
      where t.direction = 'inbound' and t.status not in ('cancelled', 'duplicate')),
    'trucks_unloaded', (
      select jsonb_build_object(
        'today', count(*) filter (where (q.posted_at at time zone 'Asia/Kolkata')::date = v_today),
        'total', count(*))
      from public.qc_inbound q where q.status = 'posted'),
    'net_unloaded_kg', (
      select jsonb_build_object(
        'today', coalesce(sum(l.line_net_kg) filter (where (q.posted_at at time zone 'Asia/Kolkata')::date = v_today), 0),
        'total', coalesce(sum(l.line_net_kg), 0))
      from public.qc_inbound q join public.qc_inbound_lines l on l.qc_id = q.id
      where q.status = 'posted'),
    'unloaded_by_location', coalesce((
      select jsonb_agg(jsonb_build_object('location', x.location, 'variety', x.variety, 'today_kg', x.today_kg, 'total_kg', x.total_kg)
                       order by x.location, x.variety)
      from (
        select coalesce(lo.name, 'No location') as location, v.name as variety,
               coalesce(sum(l.line_net_kg) filter (where (q.posted_at at time zone 'Asia/Kolkata')::date = v_today), 0) as today_kg,
               coalesce(sum(l.line_net_kg), 0) as total_kg
        from public.qc_inbound q
        join public.qc_inbound_lines l on l.qc_id = q.id
        join public.varieties v on v.id = l.variety_id
        left join public.locations lo on lo.id = q.location_id
        where q.status = 'posted'
        group by 1, 2) x), '[]'::jsonb),
    'unloading_area', coalesce((
      select jsonb_agg(jsonb_build_object('location', x.location, 'variety', x.variety, 'kg', x.kg) order by x.location, x.variety)
      from (
        select lo.name as location, v.name as variety, sum(b.on_hand_kg) as kg
        from public.stock_balances b
        join public.locations lo on lo.id = b.location_id
        join public.varieties v on v.id = b.variety_id
        where lo.kind in ('yard', 'raw_store')
        group by 1, 2
        having sum(b.on_hand_kg) > 0) x), '[]'::jsonb));
end;
$$;
revoke execute on function public.unloading_dashboard() from public, anon;
grant execute on function public.unloading_dashboard() to authenticated;

commit;
