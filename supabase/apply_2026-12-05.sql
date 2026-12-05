-- Apply on live: migration 041 (Assign sauda: PO or SO). Run once in the Supabase SQL Editor.
begin;
-- Assign sauda: the operator says whether a truck is a purchase (PO) or a sale (SO)
-- (client, 5 Dec 2026).
--
-- The weighbridge machine sends no direction, so every truck arrives as a purchase
-- (inbound) and was offered only the POs. A sales lorry comes in empty: its first weight
-- is the empty (tare) weight. Choosing an SO for it at Assign sauda:
--   * turns the ticket into a sales ticket (outbound); the first weight becomes the tare,
--     so the loaded weight that follows is the gross,
--   * puts the SO line on the ticket (so_line_id), with the SO's customer and broker,
--   * takes it off the purchase side (PO, Purchase QC) and shows it in Sales QC with the
--     SO already picked.
-- Choosing a PO for a truck that was made a sale turns it back the same way.
-- Neither is allowed once QC has started on the other side.

alter table public.weighbridge_tickets add column if not exists so_line_id uuid references public.so_lines (id);
comment on column public.weighbridge_tickets.so_line_id is
  'Sales order line picked for this (outbound) truck at the weighbridge. Sales QC starts with it.';

-- ---------------------------------------------------------------------------
-- 1. Make the truck a sale on an SO line
-- ---------------------------------------------------------------------------
create or replace function public.set_ticket_sale(p_ticket uuid, p_so_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  s record;
begin
  perform public.require_role('weighbridge_operator', 'admin', 'management');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status not in ('awaiting_qc', 'qc_in_progress') then
    raise exception 'Ticket % is %; it cannot be put on a sales order here.', t.pid, t.status;
  end if;

  select sl.id, so.so_no, so.status, so.customer_id, so.broker_id into s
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
     set so_line_id = p_so_line
    from public.qc_outbound q
   where q.id = l.qc_id and q.ticket_id = p_ticket and q.status = 'draft'
     and (l.so_line_id is null or l.so_line_id = t.so_line_id);
  perform set_config('app.via_rpc', 'off', true);
end;
$$;
revoke execute on function public.set_ticket_sale(uuid, uuid) from public, anon;
grant execute on function public.set_ticket_sale(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. PO sauda: a truck that was made a sale turns back into a purchase
-- ---------------------------------------------------------------------------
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
  perform public.require_role('weighbridge_operator', 'admin', 'management');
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
     set po_line_id = v_lines[1]
    from public.qc_inbound q
   where q.id = l.qc_id and q.ticket_id = p_ticket and q.status in ('draft', 'submitted')
     and v_lines is not null and t.direction = 'inbound'
     and (l.po_line_id is null or l.po_line_id = t.po_line_id);
  perform set_config('app.via_rpc', 'off', true);
end;
$$;
revoke execute on function public.set_ticket_saudas(uuid, uuid, uuid, uuid[]) from public, anon;
grant execute on function public.set_ticket_saudas(uuid, uuid, uuid, uuid[]) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. The weighbridge's SO list shows what each SO line has left
-- ---------------------------------------------------------------------------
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
    and public.has_role('admin', 'management', 'weighbridge_operator', 'commercial', 'qc_head', 'qc_unloading')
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
    and public.has_role('admin', 'management', 'weighbridge_operator', 'commercial', 'qc_head', 'qc_unloading')
  order by 11 desc, 2, 7;
$$;
revoke execute on function public.weighbridge_open_saudas(text) from public, anon;
grant execute on function public.weighbridge_open_saudas(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Sales QC's lorry list shows the SO picked at the weighbridge
-- ---------------------------------------------------------------------------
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
    and (q.k = ''
         or t.rst::text = q.k
         or t.vehicle_key like '%' || q.k || '%'
         or (t.status in ('awaiting_qc', 'qc_in_progress')
             and exists (select 1 from public.sales_orders so where so.status = 'open' and (upper(so.so_no) = q.k or upper(so.so_no) = 'SO-' || q.k))))
  order by (t.status in ('awaiting_qc', 'qc_in_progress')) desc, t.weighed_at desc
  limit 30;
$$;
revoke execute on function public.sales_qc_search(text) from anon;
commit;
