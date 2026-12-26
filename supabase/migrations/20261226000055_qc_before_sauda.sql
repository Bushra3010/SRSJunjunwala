-- QC does not wait for the sauda; the accountant corrects a wrong one (client, 26 Dec 2026).
--
--  * A truck reaches QC as soon as it is weighed, with or without a PO / SO.
--  * The QC entry is kept as submitted until the sauda is assigned and approved. Only then is it posted
--    (stock, purchase slip). A purchase entry posts by itself at that moment.
--  * There is no "send back" any more: at approval the accountant puts the right PO / SO on the truck.
--
-- Setting qc_waits_for_sauda (0 = off, the default; 1 = QC starts only after the approval, as before).

insert into public.calc_settings (key, value, description) values
  ('qc_waits_for_sauda', 0, 'QC: 0 = a truck reaches QC as soon as it is weighed, the sauda and its approval can follow; 1 = QC starts only after the sauda is approved')
on conflict (key) do nothing;

create or replace function public.qc_inbound_needs_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  if new.amends_id is not null then return new; end if;
  if public.calc_setting('qc_waits_for_sauda', 0) = 0 then return new; end if;
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if t.direction <> 'inbound' then return new; end if;
  if t.po_line_id is null then
    if public.calc_setting('qc_needs_sauda', 1) = 0 then return new; end if;
    raise exception 'RST % has no sauda yet. The weighbridge assigns the sauda first (Weighbridge -> Assign sauda); then QC can start.', t.rst
      using errcode = 'P0001';
  end if;
  if not public.sauda_cleared(t.sauda_approved_at) then
    raise exception 'The sauda of RST % is waiting for the accountant''s approval; then QC can start.', t.rst using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create or replace function public.qc_outbound_needs_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  if new.amends_id is not null then return new; end if;
  if public.calc_setting('qc_waits_for_sauda', 0) = 0 then return new; end if;
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if public.sauda_cleared(t.sauda_approved_at) then return new; end if;
  if t.so_line_id is null then
    raise exception 'RST % has no sales order yet. Assign it first (Weighbridge -> Assign sauda); then QC can start.', t.rst using errcode = 'P0001';
  end if;
  raise exception 'The sales order of RST % is waiting for the accountant''s approval; then QC can start.', t.rst using errcode = 'P0001';
end;
$$;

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
    and (public.calc_setting('qc_waits_for_sauda', 0) = 0 or (t.po_line_id is not null and public.sauda_cleared(t.sauda_approved_at)) or qi.id is not null or public.calc_setting('qc_needs_sauda', 1) = 0)
    and (q.k = ''
         or t.rst::text = q.k
         or t.vehicle_key like '%' || q.k || '%'
         or (t.status in ('awaiting_qc', 'qc_in_progress')
             and exists (select 1 from public.purchase_orders po where po.status = 'open' and (upper(po.po_no) = q.k or upper(po.po_no) = 'PO-' || q.k))))
  order by (t.status in ('awaiting_qc', 'qc_in_progress')) desc, t.weighed_at desc
  limit 30;
$$;

create or replace function public.sales_qc_search(p_query text)
returns table (ticket_id uuid, rst integer, vehicle_no text, vehicle_type text, gross_kg numeric, tare_kg numeric, net_kg numeric,
               weighed_at timestamptz, ticket_status text, qc_id uuid, qc_status text, so_no text, party text)
language sql stable security definer set search_path = public as $$
  with q as (select upper(regexp_replace(coalesce(p_query, ''), '\s', '', 'g')) as k)
  select t.id, t.rst, t.vehicle_no, t.vehicle_type, t.gross_kg, t.tare_kg, t.net_kg, t.weighed_at, t.status::text,
         qo.id, qo.status::text,
         coalesce(
           (select so.so_no from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
            join public.sales_orders so on so.id = sl.so_id where l.qc_id = qo.id order by l.line_no limit 1),
           (select so.so_no from public.so_lines sl join public.sales_orders so on so.id = sl.so_id where sl.id = t.so_line_id)),
         coalesce(
           (select p.name from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
            join public.sales_orders so on so.id = sl.so_id join public.parties p on p.id = so.customer_id
            where l.qc_id = qo.id order by l.line_no limit 1),
           (select p.name from public.parties p where p.id = t.party_id))
  from public.weighbridge_tickets t
  cross join q
  left join public.qc_outbound qo on qo.ticket_id = t.id and qo.status in ('draft', 'submitted', 'posted')
  where public.has_role('admin', 'qc_loading', 'qc_head')
    and t.direction = 'outbound'
    and t.status in ('awaiting_qc', 'qc_in_progress', 'submitted', 'posted')
    and t.weighed_at > now() - interval '45 days'
    and (public.calc_setting('qc_waits_for_sauda', 0) = 0 or qo.id is not null or public.sauda_cleared(t.sauda_approved_at))
    and (q.k = ''
         or t.rst::text = q.k
         or t.vehicle_key like '%' || q.k || '%'
         or (t.status in ('awaiting_qc', 'qc_in_progress')
             and exists (select 1 from public.sales_orders so where so.status = 'open' and (upper(so.so_no) = q.k or upper(so.so_no) = 'SO-' || q.k))))
  order by (t.status in ('awaiting_qc', 'qc_in_progress')) desc, t.weighed_at desc
  limit 30;
$$;

-- ---------------------------------------------------------------------------
-- The QC entry follows the truck's sauda
-- ---------------------------------------------------------------------------
create or replace function public.ticket_sauda_approval_reset()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.po_line_id is not distinct from old.po_line_id and new.so_line_id is not distinct from old.so_line_id
     and new.po_line_ids is not distinct from old.po_line_ids then
    return new;
  end if;
  -- After posting, accounts may move the truck to another PO; that has its own check.
  if old.status = 'posted' or public.calc_setting('sauda_needs_approval', 1) = 0 then return new; end if;
  if old.sauda_approved_at is not null and (old.po_line_id is not null or old.so_line_id is not null)
     and auth.uid() is not null and not public.has_role('admin', 'management', 'accountant') then
    raise exception 'The sauda of RST % is already approved. Only the accountant can change it (Accounts -> Sauda approval).', old.rst using errcode = 'P0001';
  end if;
  -- QC already running: an administrator's change stands without a second approval.
  if old.status <> 'awaiting_qc' and old.sauda_approved_at is not null then return new; end if;
  new.sauda_approved_at := null;
  new.sauda_approved_by := null;
  if new.po_line_id is not null or new.so_line_id is not null then new.sauda_return_note := null; end if;
  return new;
end;
$$;

create or replace function public.set_ticket_saudas(p_ticket uuid, p_party uuid, p_broker uuid, p_po_lines uuid[])
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  v_lines uuid[] := case when p_po_lines is null or cardinality(p_po_lines) = 0 then null else p_po_lines end;
  v_party uuid := p_party;
  v_po_party uuid;
  v_variety uuid;
  r record;
begin
  perform public.require_role('weighbridge_operator', 'admin', 'management', 'accountant');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status in ('posted', 'cancelled', 'duplicate') then
    raise exception 'Ticket % is %; the party cannot be changed here.', t.pid, t.status;
  end if;

  -- PO lines on a sales ticket: it was a purchase after all.
  if v_lines is not null and t.direction = 'outbound' then
    if exists (select 1 from public.qc_outbound where ticket_id = p_ticket and status in ('draft', 'submitted', 'posted')) then
      raise exception 'Sales QC has already started on RST %. Cancel that sales entry first, then make it a purchase.', t.rst;
    end if;
    perform set_config('app.via_rpc', 'on', true);
    perform set_config('app.reason', 'Made a purchase truck at Assign sauda', true);
    update public.weighbridge_tickets
       set direction = 'inbound',
           -- A purchase lorry is weighed loaded first: a lone first weight is its gross.
           gross_kg = case when t.gross_kg is null then t.tare_kg else t.gross_kg end,
           tare_kg = case when t.gross_kg is null then null else t.tare_kg end,
           so_line_id = null
     where id = p_ticket;
    select * into t from public.weighbridge_tickets where id = p_ticket;
  end if;

  if v_lines is not null then
    if cardinality(v_lines) > 5 then raise exception 'Pick at most 5 POs for one truck.'; end if;
    if (select count(distinct x) from unnest(v_lines) x) <> cardinality(v_lines) then
      raise exception 'The same PO is picked twice.';
    end if;
    for r in
      select i, pl.variety_id, po.po_no, po.status, po.supplier_id
      from unnest(v_lines) with ordinality u(line_id, i)
      left join public.po_lines pl on pl.id = u.line_id
      left join public.purchase_orders po on po.id = pl.po_id
      order by i
    loop
      if r.po_no is null then raise exception 'That purchase order line was not found.'; end if;
      if r.status <> 'open' then raise exception 'Purchase order % is %, not open.', r.po_no, r.status; end if;
      if v_variety is null then v_variety := r.variety_id;
      elsif r.variety_id <> v_variety then raise exception 'Purchase order % is for another variety; all POs on one truck must be the same variety.', r.po_no;
      end if;
      if r.supplier_id is not null then
        if p_party is not null and r.supplier_id <> p_party then raise exception 'Purchase order % belongs to another party.', r.po_no; end if;
        if v_po_party is not null and r.supplier_id <> v_po_party then
          raise exception 'Purchase order % belongs to another party than the first PO; one truck is one party.', r.po_no;
        end if;
        v_po_party := r.supplier_id;
      end if;
    end loop;
    v_party := coalesce(p_party, v_po_party);
  end if;

  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Party / broker / sauda set at the weighbridge', true);
  update public.weighbridge_tickets
     set party_id = v_party, broker_id = p_broker, po_line_id = v_lines[1], po_line_ids = v_lines
   where id = p_ticket;
  -- A QC entry on this truck that is not posted yet follows the ticket.
  update public.qc_inbound
     set supplier_id = v_party, broker_id = p_broker
   where ticket_id = p_ticket and status in ('draft', 'submitted');
  -- Its line follows the first PO when it was on the ticket's earlier PO.
  update public.qc_inbound_lines l
     set po_line_id = case when l.variety_id = v_variety then v_lines[1] end
    from public.qc_inbound q
   where q.id = l.qc_id and q.ticket_id = p_ticket and q.status in ('draft', 'submitted')
     and v_lines is not null and t.direction = 'inbound'
     and (l.po_line_id is null or l.po_line_id = t.po_line_id);
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

create or replace function public.set_ticket_sale(p_ticket uuid, p_so_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  s record;
begin
  perform public.require_role('weighbridge_operator', 'admin', 'management', 'accountant');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status not in ('awaiting_qc', 'qc_in_progress', 'submitted') then
    raise exception 'Ticket % is %; it cannot be put on a sales order here.', t.pid, t.status;
  end if;

  select sl.id, sl.variety_id, so.so_no, so.status, so.customer_id, so.broker_id into s
  from public.so_lines sl join public.sales_orders so on so.id = sl.so_id
  where sl.id = p_so_line;
  if s.id is null then raise exception 'That sales order line was not found.'; end if;
  if s.status <> 'open' then raise exception 'Sales order % is %, not open.', s.so_no, s.status; end if;

  if t.direction = 'inbound' then
    if exists (select 1 from public.qc_inbound where ticket_id = p_ticket and status in ('draft', 'submitted', 'posted')) then
      raise exception 'Purchase QC has already started on RST %. Cancel that QC entry first, then make it a sale.', t.rst;
    end if;
  end if;

  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Made a sales truck at Assign sauda (' || s.so_no || ')', true);
  update public.weighbridge_tickets
     set direction = 'outbound',
         -- A sales lorry is weighed empty first: a lone first weight is its tare.
         tare_kg = case when t.direction = 'inbound' and t.tare_kg is null then t.gross_kg else t.tare_kg end,
         gross_kg = case when t.direction = 'inbound' and t.tare_kg is null then null else t.gross_kg end,
         so_line_id = p_so_line,
         po_line_id = null,
         po_line_ids = null,
         party_id = s.customer_id,
         broker_id = s.broker_id
   where id = p_ticket;
  -- A sales QC draft on this truck follows the SO when it had none or the earlier one.
  update public.qc_outbound_lines l
     set so_line_id = case when l.variety_id = s.variety_id then p_so_line end
    from public.qc_outbound q
   where q.id = l.qc_id and q.ticket_id = p_ticket and q.status in ('draft', 'submitted')
     and (l.so_line_id is null or l.so_line_id = t.so_line_id);
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

create or replace function public.weighbridge_open_saudas(p_direction text default 'inbound')
returns table (line_id uuid, order_no text, party_id uuid, party text, broker_id uuid, broker text,
               variety_id uuid, variety text, ordered_kg numeric, remaining_kg numeric, order_date date,
               vehicle_type text, vehicle_count integer, vehicles_left integer)
language sql stable security definer set search_path = public as $$
  select l.id, po.po_no, po.supplier_id, pa.name, po.broker_id, br.name, l.variety_id, v.name,
         l.ordered_kg, b.remaining_kg, po.order_date,
         l.vehicle_type, l.vehicle_count, case when l.vehicle_type is not null then l.vehicle_count - b.vehicles_used end
  from public.purchase_orders po
  join public.po_lines l on l.po_id = po.id
  join public.po_line_balances b on b.po_line_id = l.id
  join public.varieties v on v.id = l.variety_id
  left join public.parties pa on pa.id = po.supplier_id
  left join public.brokers br on br.id = po.broker_id
  where p_direction = 'inbound' and po.status = 'open'
    and public.has_role('admin', 'management', 'weighbridge_operator', 'commercial', 'qc_head', 'qc_unloading', 'accountant')
  union all
  select l.id, so.so_no, so.customer_id, pa.name, so.broker_id, br.name, l.variety_id, v.name,
         l.ordered_kg,
         l.ordered_kg - coalesce((select sum(ol.qty_kg) from public.qc_outbound_lines ol join public.qc_outbound q on q.id = ol.qc_id
                                  where ol.so_line_id = l.id and q.status = 'posted'), 0),
         so.order_date, null::text, null::integer, null::integer
  from public.sales_orders so
  join public.so_lines l on l.so_id = so.id
  join public.varieties v on v.id = l.variety_id
  left join public.parties pa on pa.id = so.customer_id
  left join public.brokers br on br.id = so.broker_id
  where p_direction = 'outbound' and so.status = 'open'
    and public.has_role('admin', 'management', 'weighbridge_operator', 'commercial', 'qc_head', 'qc_unloading', 'accountant')
  order by 11 desc, 2, 7;
$$;

-- Submitting: lines without a sauda take the truck's, when the variety is the same.
create or replace function public.qc_inbound_link_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  v_variety uuid;
begin
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if t.po_line_id is null then return new; end if;
  select variety_id into v_variety from public.po_lines where id = t.po_line_id;
  update public.qc_inbound_lines set po_line_id = t.po_line_id
   where qc_id = new.id and variety_id = v_variety and not (coalesce(po_line_id = any (coalesce(t.po_line_ids, array[t.po_line_id])), false));
  if new.amends_id is null and t.sauda_approved_at is not null and public.calc_setting('qc_needs_sauda', 1) <> 0
     and not exists (select 1 from public.qc_inbound_lines where qc_id = new.id and variety_id = v_variety) then
    raise exception 'The sauda of RST % is for %. Check the variety.', t.rst, (select name from public.varieties where id = v_variety);
  end if;
  new.supplier_id := coalesce(new.supplier_id, t.party_id);
  new.broker_id := coalesce(new.broker_id, t.broker_id);
  return new;
end;
$$;
drop trigger if exists qc_inbound_link_sauda on public.qc_inbound;
create trigger qc_inbound_link_sauda before update of status on public.qc_inbound
  for each row when (new.status = 'submitted' and old.status = 'draft') execute function public.qc_inbound_link_sauda();

-- A sales lorry without an SO on which the QC man picked one: it goes to the accountant like any other.
create or replace function public.qc_outbound_link_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  s record;
begin
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if t.so_line_id is null then
    select sl.id, so.customer_id, so.broker_id into s
    from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id join public.sales_orders so on so.id = sl.so_id
    where l.qc_id = new.id order by l.line_no limit 1;
    if s.id is not null then
      update public.weighbridge_tickets set so_line_id = s.id, party_id = s.customer_id, broker_id = s.broker_id where id = t.id;
    end if;
  else
    update public.qc_outbound_lines set so_line_id = t.so_line_id
     where qc_id = new.id and so_line_id is null and variety_id = (select variety_id from public.so_lines where id = t.so_line_id);
  end if;
  return new;
end;
$$;
drop trigger if exists qc_outbound_link_sauda on public.qc_outbound;
create trigger qc_outbound_link_sauda before update of status on public.qc_outbound
  for each row when (new.status = 'submitted' and old.status = 'draft') execute function public.qc_outbound_link_sauda();

create or replace function public.submit_qc_outbound(p_id uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  q public.qc_outbound;
  v_lines integer;
  v_bad integer;
begin
  perform public.require_role('qc_loading', 'qc_head', 'admin');
  select * into q from public.qc_outbound where id = p_id for update;
  if not found then raise exception 'QC record not found'; end if;
  if q.status <> 'draft' then raise exception 'Only drafts can be submitted (current: %)', q.status; end if;
  if public.has_role('qc_loading') and q.qc_user <> auth.uid() then
    raise exception 'This QC record is assigned to another operator';
  end if;
  if q.location_id is null then raise exception 'Loading location is required'; end if;
  if coalesce(btrim(q.driver_phone), '') = '' then raise exception 'Driver phone number is required'; end if;

  select count(*) into v_lines from public.qc_outbound_lines where qc_id = p_id;
  if v_lines = 0 then raise exception 'Add at least one variety line'; end if;

  select count(*) into v_bad from public.qc_outbound_lines where qc_id = p_id and so_line_id is null;
  if v_bad > 0 and (select public.sauda_cleared(sauda_approved_at) from public.weighbridge_tickets where id = q.ticket_id) then raise exception 'Every variety line must be linked to a sales order line'; end if;

  select count(*) into v_bad
  from public.qc_outbound_lines ol
  join public.so_lines sl on sl.id = ol.so_line_id
  join public.sales_orders so on so.id = sl.so_id
  where ol.qc_id = p_id and (sl.variety_id <> ol.variety_id or so.status <> 'open');
  if v_bad > 0 then raise exception 'A linked SO line does not match the variety or the SO is not open'; end if;

  perform set_config('app.via_rpc', 'on', true);
  update public.qc_outbound set status = 'submitted', submitted_at = now() where id = p_id;
  perform public.set_ticket_status(q.ticket_id, 'submitted');
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Posting waits for the approval
-- ---------------------------------------------------------------------------
create or replace function public.qc_post_needs_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  if new.amends_id is not null then return new; end if;
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if tg_table_name = 'qc_inbound' then
    if public.calc_setting('qc_needs_sauda', 1) = 0 then return new; end if;
    if t.po_line_id is null then raise exception 'RST % has no sauda yet. The entry posts once the sauda is assigned and approved.', t.rst using errcode = 'P0001'; end if;
  elsif public.calc_setting('sauda_needs_approval', 1) <> 0
        and exists (select 1 from public.qc_outbound_lines where qc_id = new.id and so_line_id is null) then
    raise exception 'RST % has no sales order on every line yet. Assign it first (Weighbridge -> Assign sauda).', t.rst using errcode = 'P0001';
  end if;
  if not public.sauda_cleared(t.sauda_approved_at) then
    raise exception 'The sauda of RST % is waiting for the accountant''s approval; the entry can be posted after it.', t.rst using errcode = 'P0001';
  end if;
  return new;
end;
$$;
drop trigger if exists qc_inbound_post_needs_sauda on public.qc_inbound;
create trigger qc_inbound_post_needs_sauda before update of status on public.qc_inbound
  for each row when (new.status = 'posted' and old.status = 'submitted') execute function public.qc_post_needs_sauda();
drop trigger if exists qc_outbound_post_needs_sauda on public.qc_outbound;
create trigger qc_outbound_post_needs_sauda before update of status on public.qc_outbound
  for each row when (new.status = 'posted' and old.status = 'submitted') execute function public.qc_post_needs_sauda();

-- The approval (or the second weight), whichever comes last, posts a submitted purchase entry.
drop trigger if exists ticket_inbound_auto_post on public.weighbridge_tickets;
create constraint trigger ticket_inbound_auto_post after update of net_kg, gross_kg, tare_kg, sauda_approved_at on public.weighbridge_tickets
  deferrable initially deferred
  for each row when (new.net_kg is not null and (old.net_kg is null or (old.sauda_approved_at is null and new.sauda_approved_at is not null)))
  execute function public.qc_inbound_auto_post_trigger();

-- ---------------------------------------------------------------------------
-- The accountant: approve, or put the right sauda on
-- ---------------------------------------------------------------------------
drop function if exists public.return_ticket_sauda(uuid, text);

create or replace function public.approve_ticket_sauda(p_ticket uuid, p_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  v_qc text;
  v_sauda text;
begin
  perform public.require_role('accountant', 'admin', 'management');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status in ('posted', 'cancelled', 'duplicate', 'exception') then raise exception 'RST % is %; there is nothing to approve.', t.rst, t.status; end if;
  if coalesce(t.po_line_id, t.so_line_id) is null then raise exception 'RST % has no PO or SO yet. Assign it first.', t.rst; end if;
  if coalesce(t.po_line_id, t.so_line_id) is distinct from p_line then
    raise exception 'The sauda of RST % was changed meanwhile. Check it again.', t.rst;
  end if;
  if t.sauda_approved_at is not null then return; end if;
  -- QC may already be in: what it recorded has to be what the sauda is for.
  select string_agg(distinct v.name, ', ') into v_qc from (
    select l.variety_id from public.qc_inbound q join public.qc_inbound_lines l on l.qc_id = q.id where q.ticket_id = t.id and q.status = 'submitted' and t.direction = 'inbound'
    union all
    select l.variety_id from public.qc_outbound q join public.qc_outbound_lines l on l.qc_id = q.id where q.ticket_id = t.id and q.status = 'submitted' and t.direction = 'outbound'
  ) x join public.varieties v on v.id = x.variety_id;
  select v.name into v_sauda from public.varieties v
   where v.id = coalesce((select variety_id from public.po_lines where id = t.po_line_id), (select variety_id from public.so_lines where id = t.so_line_id));
  if v_qc is not null and not (v_sauda = any (string_to_array(v_qc, ', '))) then
    raise exception 'QC recorded % on RST %, but this sauda is for %. Choose the right sauda, or ask the QC head to return the entry.', v_qc, t.rst, v_sauda;
  end if;
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Sauda approved', true);
  update public.weighbridge_tickets set sauda_approved_at = now(), sauda_approved_by = auth.uid(), sauda_return_note = null where id = p_ticket;
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

create or replace function public.change_ticket_sauda(p_ticket uuid, p_kind text, p_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  o record;
  v_old_party uuid;
  v_old_broker uuid;
begin
  perform public.require_role('accountant', 'admin', 'management');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status not in ('awaiting_qc', 'qc_in_progress', 'submitted') then raise exception 'RST % is already %; the sauda cannot be changed here.', t.rst, t.status; end if;
  -- The approval comes off first; the new sauda is approved below.
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Sauda corrected by the accountant', true);
  update public.weighbridge_tickets set sauda_approved_at = null, sauda_approved_by = null where id = p_ticket;
  perform set_config('app.via_rpc', 'off', true);
  if p_kind = 'so' then
    perform public.set_ticket_sale(p_ticket, p_line);
    perform set_config('app.via_rpc', 'on', true);
    update public.qc_outbound_lines l set so_line_id = p_line
      from public.qc_outbound q, public.so_lines sl
     where q.id = l.qc_id and q.ticket_id = p_ticket and q.status in ('draft', 'submitted') and sl.id = p_line and sl.variety_id = l.variety_id
       and (select count(*) from public.qc_outbound_lines x where x.qc_id = q.id) = 1;
    perform set_config('app.via_rpc', 'off', true);
  else
    select po.supplier_id, po.broker_id into o from public.po_lines pl join public.purchase_orders po on po.id = pl.po_id where pl.id = p_line;
    if not found then raise exception 'That purchase order line was not found.'; end if;
    -- Party and broker come from the new PO; what the operator typed stays only when no PO gave it.
    select po.supplier_id, po.broker_id into v_old_party, v_old_broker from public.po_lines pl join public.purchase_orders po on po.id = pl.po_id where pl.id = t.po_line_id;
    perform public.set_ticket_saudas(p_ticket,
      coalesce(o.supplier_id, case when v_old_party is null then t.party_id end),
      coalesce(o.broker_id, case when v_old_broker is null then t.broker_id end), array[p_line]);
  end if;
  perform public.approve_ticket_sauda(p_ticket, p_line);
end;
$$;

drop function if exists public.sauda_approvals(boolean);
create or replace function public.sauda_approvals(p_done boolean default false)
returns table (ticket_id uuid, rst integer, vehicle_no text, vehicle_type text, direction text, gross_kg numeric, tare_kg numeric, net_kg numeric,
               weighed_at timestamptz, line_id uuid, order_no text, more_orders integer, party text, broker text, variety text,
               rate_per_qtl numeric, remaining_kg numeric, approved_at timestamptz, approved_by text, ticket_status text, qc_variety text)
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.require_role('accountant', 'admin', 'management');
  return query
  select t.id, t.rst, t.vehicle_no, t.vehicle_type, t.direction::text, t.gross_kg, t.tare_kg, t.net_kg, t.weighed_at,
         coalesce(t.po_line_id, t.so_line_id), coalesce(po.po_no, so.so_no), greatest(coalesce(cardinality(t.po_line_ids), 1) - 1, 0),
         pa.name, br.name, v.name, coalesce(pl.rate_per_qtl, sl.rate_per_qtl),
         case when pl.id is not null then (select b.remaining_kg from public.po_line_balances b where b.po_line_id = pl.id)
              else sl.ordered_kg - coalesce((select sum(ol.qty_kg) from public.qc_outbound_lines ol join public.qc_outbound q on q.id = ol.qc_id
                                             where ol.so_line_id = sl.id and q.status = 'posted'), 0) end,
         t.sauda_approved_at, pr.full_name, t.status::text,
         (select string_agg(distinct qv.name, ', ') from (
            select l.variety_id from public.qc_inbound q join public.qc_inbound_lines l on l.qc_id = q.id where q.ticket_id = t.id and q.status in ('draft', 'submitted', 'posted')
            union all
            select l.variety_id from public.qc_outbound q join public.qc_outbound_lines l on l.qc_id = q.id where q.ticket_id = t.id and q.status in ('draft', 'submitted', 'posted')
          ) x join public.varieties qv on qv.id = x.variety_id)
  from public.weighbridge_tickets t
  left join public.po_lines pl on pl.id = t.po_line_id
  left join public.purchase_orders po on po.id = pl.po_id
  left join public.so_lines sl on sl.id = t.so_line_id
  left join public.sales_orders so on so.id = sl.so_id
  left join public.varieties v on v.id = coalesce(pl.variety_id, sl.variety_id)
  left join public.parties pa on pa.id = t.party_id
  left join public.brokers br on br.id = t.broker_id
  left join public.profiles pr on pr.id = t.sauda_approved_by
  where coalesce(t.po_line_id, t.so_line_id) is not null
    and t.status not in ('cancelled', 'duplicate', 'exception')
    and case when p_done then t.sauda_approved_by is not null and t.sauda_approved_at > now() - interval '7 days'
             else t.sauda_approved_at is null and t.status <> 'posted' and public.calc_setting('sauda_needs_approval', 1) <> 0 end
  order by case when p_done then t.sauda_approved_at end desc, t.weighed_at
  limit 200;
end;
$$;

do $$
declare f text;
begin
  foreach f in array array['change_ticket_sauda(uuid, text, uuid)', 'sauda_approvals(boolean)'] loop
    execute 'revoke execute on function public.' || f || ' from public, anon';
    execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
end $$;
