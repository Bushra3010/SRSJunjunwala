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
