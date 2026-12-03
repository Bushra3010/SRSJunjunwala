-- Migration 20261203000039 (QC only after the sauda; machine RST wins over a hand-typed one). Run once in the Supabase SQL Editor.
begin;

-- ==== 20261203000039_qc_after_sauda.sql
-- Purchase QC only after the sauda is assigned (client, 3 Dec 2026).
--
-- Flow: the truck is weighed (gross) -> it appears in Assign sauda -> the weighbridge
-- operator assigns the sauda -> only then does the truck reach QC (the QC man can see it
-- and start the entry). After unloading, the second weight completes the ticket.
--
-- Setting qc_needs_sauda (1 = on, the default; 0 = QC may start without a sauda).

insert into public.calc_settings (key, value, description) values
  ('qc_needs_sauda', 1, 'Purchase QC: 1 = a truck reaches QC only after its sauda is assigned at the weighbridge; 0 = QC may start without one')
on conflict (key) do nothing;

-- No purchase QC entry on a truck without a sauda. A correction of a reversed entry
-- (amends_id) is allowed, as the truck was already through QC once.
create or replace function public.qc_inbound_needs_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  if public.calc_setting('qc_needs_sauda', 1) = 0 or new.amends_id is not null then
    return new;
  end if;
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if t.direction = 'inbound' and t.po_line_id is null then
    raise exception 'RST % has no sauda yet. The weighbridge assigns the sauda first (Weighbridge -> Assign sauda); then QC can start.', t.rst
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;
drop trigger if exists qc_inbound_needs_sauda on public.qc_inbound;
create trigger qc_inbound_needs_sauda before insert on public.qc_inbound
  for each row execute function public.qc_inbound_needs_sauda();

-- The QC man's truck list (Purchase QC phone screen) shows only trucks with a sauda,
-- plus any truck that already has a QC entry.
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
    and (t.po_line_id is not null or qi.id is not null or public.calc_setting('qc_needs_sauda', 1) = 0)
    and (q.k = ''
         or t.rst::text = q.k
         or t.vehicle_key like '%' || q.k || '%'
         or (t.status in ('awaiting_qc', 'qc_in_progress')
             and exists (select 1 from public.purchase_orders po where po.status = 'open' and (upper(po.po_no) = q.k or upper(po.po_no) = 'PO-' || q.k))))
  order by (t.status in ('awaiting_qc', 'qc_in_progress')) desc, t.weighed_at desc
  limit 30;
$$;
revoke execute on function public.purchase_qc_search(text) from anon;

-- ---------------------------------------------------------------------------
-- Machine trucks no longer land in Exceptions because of a hand-typed RST
-- ---------------------------------------------------------------------------
-- Seen on 3 Dec: RST 2 was typed in by hand (Capture ticket, UP32HH2342); later the
-- weighbridge machine sent its own RST 2 (UP41T7395) and that real truck went to
-- Exceptions instead of Assign sauda. The machine is the source of RST numbers, so when
-- a machine ticket's RST clashes ONLY with hand-typed tickets, it goes to Assign sauda
-- as normal and the clash is noted on it. Two machine tickets with one RST, or a hand
-- entry that clashes, still need a person (Exceptions).
create or replace function public.wb_ticket_before_insert()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_local_date date;
  v_key text;
  v_dup uuid;
  v_conflict uuid;
  v_typed text;
begin
  new.created_by := coalesce(auth.uid(), new.created_by);
  new.vehicle_no := upper(btrim(coalesce(new.vehicle_no, '')));
  v_key := regexp_replace(new.vehicle_no, '[^A-Z0-9]', '', 'g');
  new.status := 'awaiting_qc';
  new.exception_reason := null;
  new.duplicate_of := null;

  v_local_date := (new.weighed_at at time zone 'Asia/Kolkata')::date;

  if new.cycle_id is null then
    select c.id into new.cycle_id
    from public.rst_cycles c
    where c.plant_id = new.plant_id
      and c.starts_on <= v_local_date
      and (c.ends_on is null or c.ends_on >= v_local_date)
    order by c.starts_on desc
    limit 1;
  end if;

  if new.cycle_id is null then
    new.status := 'exception';
    new.exception_reason := 'No RST cycle covers the ticket date. Create or adjust an RST cycle, then resolve.';
    return new;
  end if;

  if v_key = '' or (new.gross_kg is null and new.tare_kg is null) then
    new.status := 'exception';
    new.exception_reason := 'Incomplete ticket: vehicle number and at least one weight are required.';
    return new;
  end if;

  if new.gross_kg is not null and new.tare_kg is not null and new.gross_kg <= new.tare_kg then
    new.status := 'exception';
    new.exception_reason := 'Invalid weights: gross must be greater than tare.';
    return new;
  end if;

  -- Same RST + cycle + vehicle already captured => duplicate message/ticket.
  select t.id into v_dup
  from public.weighbridge_tickets t
  where t.plant_id = new.plant_id
    and t.cycle_id = new.cycle_id
    and t.rst = new.rst
    and t.vehicle_key = v_key
    and t.status not in ('cancelled', 'duplicate')
  order by t.created_at
  limit 1;

  if v_dup is not null then
    new.status := 'duplicate';
    new.duplicate_of := v_dup;
    new.exception_reason := 'Same RST, cycle and vehicle already captured.';
    return new;
  end if;

  -- Same RST in the same cycle but a different vehicle.
  select t.id into v_conflict
  from public.weighbridge_tickets t
  where t.plant_id = new.plant_id
    and t.cycle_id = new.cycle_id
    and t.rst = new.rst
    and t.status not in ('cancelled', 'duplicate')
  limit 1;

  if v_conflict is not null then
    -- From the machine, and every clashing ticket was typed by hand: the machine wins.
    if new.device_id is not null and not exists (
         select 1 from public.weighbridge_tickets t
         where t.plant_id = new.plant_id and t.cycle_id = new.cycle_id and t.rst = new.rst
           and t.status not in ('cancelled', 'duplicate') and t.device_id is not null) then
      select string_agg(t.pid || ' (' || t.vehicle_no || ')', ', ' order by t.created_at) into v_typed
      from public.weighbridge_tickets t
      where t.plant_id = new.plant_id and t.cycle_id = new.cycle_id and t.rst = new.rst
        and t.status not in ('cancelled', 'duplicate');
      new.resolution_note := format('RST %s was also typed in by hand on %s. The weighbridge machine''s ticket is kept; check the typed entry.', new.rst, v_typed);
      return new;
    end if;
    new.status := 'exception';
    new.duplicate_of := v_conflict;
    new.exception_reason := 'RST already used in this cycle by a different vehicle. Confirm which record is correct.';
  end if;

  return new;
end;
$$;

commit;
