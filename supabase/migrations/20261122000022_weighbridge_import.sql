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
