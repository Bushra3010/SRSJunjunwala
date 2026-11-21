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
