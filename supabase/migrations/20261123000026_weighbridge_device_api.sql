-- Weighbridge machine push API (client, 23 Nov 2026).
--
-- The weighbridge software calls the ERP directly:
--   POST /api/weighbridge/v1/tickets        first weighing -> new ticket
--   PUT  /api/weighbridge/v1/tickets/{id}   second weighing
--   GET  /api/weighbridge/v1/tickets        list tickets with filters
--   POST /api/weighbridge/v1/live           live scale reading (optional)
--
-- Each machine has its own API key. Only the SHA-256 hash of the key is stored; the
-- administrator creates and revokes keys. The API routes run on the server with the
-- service role and pass the key hash to the functions below, which check it first.
-- Errors start with a code the route turns into an HTTP status:
--   UNAUTHORISED (401), VALIDATION (422), NOT_FOUND (404), CONFLICT (409).

-- ---------------------------------------------------------------------------
-- Devices
-- ---------------------------------------------------------------------------
create table if not exists public.weighbridge_devices (
  id uuid primary key default gen_random_uuid(),
  plant_id uuid not null references public.plants (id),
  name text not null,
  key_prefix text not null,
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  active boolean not null default true,
  last_seen_at timestamptz,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  revoked_by uuid,
  revoked_at timestamptz
);

alter table public.weighbridge_tickets add column if not exists device_id uuid references public.weighbridge_devices (id);

-- Latest reading per machine (one row each, overwritten on every push).
create table if not exists public.weighbridge_live (
  device_id uuid primary key references public.weighbridge_devices (id) on delete cascade,
  weight_kg numeric(12, 2) not null,
  stable boolean,
  read_at timestamptz not null,
  received_at timestamptz not null default now()
);

alter table public.weighbridge_devices enable row level security;
alter table public.weighbridge_live enable row level security;
create policy weighbridge_devices_read on public.weighbridge_devices for select to authenticated
  using (public.has_role('admin', 'management'));
create policy weighbridge_live_read on public.weighbridge_live for select to authenticated
  using (public.has_role('admin', 'management', 'weighbridge_operator', 'qc_head'));

create trigger audit_weighbridge_devices after insert or update or delete on public.weighbridge_devices
  for each row execute function public.audit_trigger();

-- Admin: register a machine (the server makes the key and passes only its hash).
create or replace function public.wb_device_create(p_name text, p_key_hash text, p_key_prefix text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  perform public.require_role('admin');
  if nullif(btrim(p_name), '') is null then raise exception 'Name the weighbridge machine.'; end if;
  insert into public.weighbridge_devices (plant_id, name, key_prefix, key_hash)
  values (coalesce((select plant_id from public.profiles where id = auth.uid()), (select id from public.plants order by created_at limit 1)),
          btrim(p_name), p_key_prefix, p_key_hash)
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.wb_device_revoke(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.require_role('admin');
  update public.weighbridge_devices set active = false, revoked_by = auth.uid(), revoked_at = now()
  where id = p_id and active;
  if not found then raise exception 'Machine not found or already revoked.'; end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- API helpers
-- ---------------------------------------------------------------------------
create or replace function public.wb_api_device(p_key_hash text)
returns public.weighbridge_devices language plpgsql security definer set search_path = public as $$
declare
  d public.weighbridge_devices;
begin
  select * into d from public.weighbridge_devices where key_hash = p_key_hash and active;
  if not found then raise exception 'UNAUTHORISED: unknown or revoked API key'; end if;
  update public.weighbridge_devices set last_seen_at = now() where id = d.id
    and (last_seen_at is null or last_seen_at < now() - interval '1 minute');
  return d;
end;
$$;

-- What the API returns for a ticket (no party, price or QC details).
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
    'created_at', t.created_at, 'updated_at', t.updated_at);
$$;

-- Find a ticket of the device's plant by ERP id, permanent ID (PID-000123) or the machine's ticket number.
create or replace function public.wb_api_find(d public.weighbridge_devices, p_ref text)
returns public.weighbridge_tickets language plpgsql stable security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  if p_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select * into t from public.weighbridge_tickets where id = p_ref::uuid and plant_id = d.plant_id;
  end if;
  if t.id is null then
    select * into t from public.weighbridge_tickets where upper(pid) = upper(p_ref) and plant_id = d.plant_id;
  end if;
  if t.id is null then
    select * into t from public.weighbridge_tickets where ticket_ref = p_ref and plant_id = d.plant_id;
  end if;
  if t.id is null then raise exception 'NOT_FOUND: no ticket %', p_ref; end if;
  return t;
end;
$$;

-- ---------------------------------------------------------------------------
-- POST /tickets — first weighing
-- ---------------------------------------------------------------------------
-- p: {rst, vehicle_no, direction, vehicle_type?, gross_kg?, tare_kg?, weighed_at?, ticket_ref?, remarks?}
-- Sending the same ticket_ref again returns the ticket already made ('exists'), never a second one.
create or replace function public.wb_api_create_ticket(p_key_hash text, p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  d public.weighbridge_devices := public.wb_api_device(p_key_hash);
  v_rst integer;
  v_vehicle text := upper(btrim(coalesce(p ->> 'vehicle_no', '')));
  v_dir text := lower(btrim(coalesce(p ->> 'direction', '')));
  v_gross numeric;
  v_tare numeric;
  v_ref text := nullif(btrim(p ->> 'ticket_ref'), '');
  v_at timestamptz;
  t public.weighbridge_tickets;
begin
  begin
    v_rst := (p ->> 'rst')::integer;
    v_gross := nullif(p ->> 'gross_kg', '')::numeric;
    v_tare := nullif(p ->> 'tare_kg', '')::numeric;
    v_at := coalesce(nullif(p ->> 'weighed_at', '')::timestamptz, now());
  exception when others then
    raise exception 'VALIDATION: rst must be a whole number, weights numbers and weighed_at an ISO date-time';
  end;
  if v_rst is null or v_rst <= 0 then raise exception 'VALIDATION: rst must be a positive whole number'; end if;
  if regexp_replace(v_vehicle, '[^A-Z0-9]', '', 'g') = '' then raise exception 'VALIDATION: vehicle_no is required'; end if;
  if v_dir not in ('inbound', 'outbound') then raise exception 'VALIDATION: direction must be inbound (purchase) or outbound (sales)'; end if;
  if v_gross is null and v_tare is null then raise exception 'VALIDATION: send the first weight as gross_kg or tare_kg'; end if;
  if coalesce(v_gross, 0) < 0 or coalesce(v_tare, 0) < 0 then raise exception 'VALIDATION: weights cannot be negative'; end if;
  if v_gross is not null and v_tare is not null and v_gross <= v_tare then raise exception 'VALIDATION: gross_kg must be greater than tare_kg'; end if;
  if v_at > now() + interval '10 minutes' then raise exception 'VALIDATION: weighed_at is in the future'; end if;

  if v_ref is not null then
    select * into t from public.weighbridge_tickets where ticket_ref = v_ref;
    if found then
      if t.plant_id <> d.plant_id or t.rst <> v_rst or t.vehicle_key <> regexp_replace(v_vehicle, '[^A-Z0-9]', '', 'g') then
        raise exception 'CONFLICT: ticket_ref % is already used by RST % (%)', v_ref, t.rst, t.vehicle_no;
      end if;
      return jsonb_build_object('result', 'exists', 'ticket', public.wb_api_ticket_json(t));
    end if;
  end if;

  insert into public.weighbridge_tickets
    (plant_id, rst, vehicle_no, vehicle_type, direction, gross_kg, tare_kg, ticket_ref, weighed_at,
     capture_method, source_payload, device_id)
  values
    (d.plant_id, v_rst, v_vehicle, nullif(btrim(p ->> 'vehicle_type'), ''), v_dir::public.movement_direction,
     v_gross, v_tare, v_ref, v_at, 'import', p::text, d.id)
  returning * into t;
  return jsonb_build_object('result', 'created', 'ticket', public.wb_api_ticket_json(t));
end;
$$;

-- ---------------------------------------------------------------------------
-- PUT /tickets/{id} — second weighing
-- ---------------------------------------------------------------------------
-- p: {second_weight_kg} fills whichever weight is missing; or {gross_kg} / {tare_kg} explicitly.
-- A weight already recorded is never overwritten: the same value again is 'unchanged',
-- a different value is a CONFLICT (a person corrects it in the ERP).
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

-- ---------------------------------------------------------------------------
-- GET /tickets and /tickets/{id}
-- ---------------------------------------------------------------------------
-- p: {rst?, vehicle_no?, status? (comma list), direction?, from?, to?, pending?, ticket_ref?, limit?, offset?}
create or replace function public.wb_api_list_tickets(p_key_hash text, p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  d public.weighbridge_devices := public.wb_api_device(p_key_hash);
  v_rst integer;
  v_from timestamptz;
  v_to timestamptz;
  v_limit integer;
  v_offset integer;
  v_status text[];
  v_vehicle text := regexp_replace(upper(coalesce(p ->> 'vehicle_no', '')), '[^A-Z0-9]', '', 'g');
  v_dir text := nullif(lower(btrim(p ->> 'direction')), '');
  v_pending boolean;
  v_total bigint;
  v_rows jsonb;
begin
  begin
    v_rst := nullif(p ->> 'rst', '')::integer;
    v_from := nullif(p ->> 'from', '')::timestamptz;
    v_to := nullif(p ->> 'to', '')::timestamptz;
    v_limit := least(greatest(coalesce(nullif(p ->> 'limit', '')::integer, 50), 1), 200);
    v_offset := greatest(coalesce(nullif(p ->> 'offset', '')::integer, 0), 0);
    v_pending := nullif(p ->> 'pending', '')::boolean;
  exception when others then
    raise exception 'VALIDATION: rst, limit and offset must be whole numbers, from / to ISO date-times, pending true or false';
  end;
  if v_dir is not null and v_dir not in ('inbound', 'outbound') then raise exception 'VALIDATION: direction must be inbound or outbound'; end if;
  if nullif(p ->> 'status', '') is not null then
    v_status := string_to_array(lower(regexp_replace(p ->> 'status', '\s', '', 'g')), ',');
    if exists (select 1 from unnest(v_status) s where s not in ('awaiting_qc', 'qc_in_progress', 'submitted', 'posted', 'duplicate', 'exception', 'cancelled')) then
      raise exception 'VALIDATION: status can be awaiting_qc, qc_in_progress, submitted, posted, duplicate, exception, cancelled';
    end if;
  end if;

  with f as (
    select t.* from public.weighbridge_tickets t
    where t.plant_id = d.plant_id
      and (v_rst is null or t.rst = v_rst)
      and (v_vehicle = '' or t.vehicle_key like '%' || v_vehicle || '%')
      and (v_status is null or t.status::text = any (v_status))
      and (v_dir is null or t.direction::text = v_dir)
      and (v_from is null or t.weighed_at >= v_from)
      and (v_to is null or t.weighed_at <= v_to)
      and (v_pending is null or (t.gross_kg is null or t.tare_kg is null) = v_pending)
      and (nullif(p ->> 'ticket_ref', '') is null or t.ticket_ref = p ->> 'ticket_ref')
  )
  select (select count(*) from f),
         coalesce((select jsonb_agg(public.wb_api_ticket_json(x) order by x.weighed_at desc, x.created_at desc)
                   from (select * from f order by weighed_at desc, created_at desc limit v_limit offset v_offset) x), '[]')
  into v_total, v_rows;
  return jsonb_build_object('total', v_total, 'limit', v_limit, 'offset', v_offset, 'tickets', v_rows);
end;
$$;

create or replace function public.wb_api_get_ticket(p_key_hash text, p_ref text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  d public.weighbridge_devices := public.wb_api_device(p_key_hash);
begin
  return jsonb_build_object('ticket', public.wb_api_ticket_json(public.wb_api_find(d, p_ref)));
end;
$$;

-- ---------------------------------------------------------------------------
-- POST /live — live scale reading
-- ---------------------------------------------------------------------------
create or replace function public.wb_api_live(p_key_hash text, p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  d public.weighbridge_devices := public.wb_api_device(p_key_hash);
  v_w numeric;
  v_at timestamptz;
  v_stable boolean;
begin
  begin
    v_w := (p ->> 'weight_kg')::numeric;
    v_at := coalesce(nullif(p ->> 'read_at', '')::timestamptz, now());
    v_stable := nullif(p ->> 'stable', '')::boolean;
  exception when others then
    raise exception 'VALIDATION: weight_kg must be a number, stable true or false, read_at an ISO date-time';
  end;
  if v_w is null then raise exception 'VALIDATION: weight_kg is required'; end if;
  if abs(v_w) > 999999 then raise exception 'VALIDATION: weight_kg is out of range'; end if;
  insert into public.weighbridge_live (device_id, weight_kg, stable, read_at, received_at)
  values (d.id, round(v_w, 2), v_stable, v_at, now())
  on conflict (device_id) do update
    set weight_kg = excluded.weight_kg, stable = excluded.stable, read_at = excluded.read_at, received_at = now();
  return jsonb_build_object('ok', true, 'device', d.name, 'weight_kg', round(v_w, 2));
end;
$$;

-- The API functions are for the server (service role) only; device and admin functions for signed-in users.
revoke execute on function public.wb_api_device(text) from public, anon, authenticated;
revoke execute on function public.wb_api_ticket_json(public.weighbridge_tickets) from public, anon, authenticated;
revoke execute on function public.wb_api_find(public.weighbridge_devices, text) from public, anon, authenticated;
revoke execute on function public.wb_api_create_ticket(text, jsonb) from public, anon, authenticated;
revoke execute on function public.wb_api_update_ticket(text, text, jsonb) from public, anon, authenticated;
revoke execute on function public.wb_api_list_tickets(text, jsonb) from public, anon, authenticated;
revoke execute on function public.wb_api_get_ticket(text, text) from public, anon, authenticated;
revoke execute on function public.wb_api_live(text, jsonb) from public, anon, authenticated;
revoke execute on function public.wb_device_create(text, text, text) from public, anon;
revoke execute on function public.wb_device_revoke(uuid) from public, anon;
grant execute on function public.wb_device_create(text, text, text) to authenticated;
grant execute on function public.wb_device_revoke(uuid) to authenticated;
-- The API routes call these with the service role.
grant execute on function public.wb_api_create_ticket(text, jsonb) to service_role;
grant execute on function public.wb_api_update_ticket(text, text, jsonb) to service_role;
grant execute on function public.wb_api_list_tickets(text, jsonb) to service_role;
grant execute on function public.wb_api_get_ticket(text, text) to service_role;
grant execute on function public.wb_api_live(text, jsonb) to service_role;
