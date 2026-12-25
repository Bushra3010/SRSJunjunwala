-- Accountant approves the sauda assigned after weighing (client, 25 Dec 2026).
--
--  * PO / SO picked on the weighing screen itself: the truck goes straight on, as before.
--  * Not known at the weighbridge: the truck is weighed without one and waits in Assign sauda.
--    Once the PO or SO is assigned there, an accountant approves it, and only then does the
--    truck reach QC. The accountant can also send it back with a reason.
--  * Weighing itself (first and second weight) never waits for this.
--
-- Setting sauda_needs_approval (1 = on, the default; 0 = no approval step).

insert into public.calc_settings (key, value, description) values
  ('sauda_needs_approval', 1, 'Assign sauda: 1 = a PO / SO assigned after weighing waits for the accountant before QC; 0 = no approval step')
on conflict (key) do nothing;

alter table public.weighbridge_tickets
  add column if not exists sauda_approved_at timestamptz,
  add column if not exists sauda_approved_by uuid references public.profiles (id),
  add column if not exists sauda_return_note text;
comment on column public.weighbridge_tickets.sauda_approved_at is
  'When the PO / SO was cleared: picked at weighing (sauda_approved_by empty) or approved by the accountant.';

-- Trucks that already have their sauda, or are already past the start of QC, carry on as they were.
select set_config('app.via_rpc', 'on', true), set_config('app.reason', 'Sauda approval introduced: earlier trucks carry on', true);
update public.weighbridge_tickets set sauda_approved_at = now()
 where sauda_approved_at is null and (po_line_id is not null or so_line_id is not null or status in ('qc_in_progress', 'submitted', 'posted'));
select set_config('app.via_rpc', 'off', true);

create or replace function public.sauda_cleared(p_approved_at timestamptz)
returns boolean language sql stable security definer set search_path = public as $$
  select p_approved_at is not null or public.calc_setting('sauda_needs_approval', 1) = 0;
$$;

-- Changing the PO / SO takes the approval off. Once approved, only an administrator or management may change it.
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
     and auth.uid() is not null and not public.has_role('admin', 'management') then
    raise exception 'The sauda of RST % is already approved. Ask the accountant to send it back, then change it.', old.rst using errcode = 'P0001';
  end if;
  -- QC already running: an administrator's change stands without a second approval.
  if old.status <> 'awaiting_qc' and old.sauda_approved_at is not null then return new; end if;
  new.sauda_approved_at := null;
  new.sauda_approved_by := null;
  if new.po_line_id is not null or new.so_line_id is not null then new.sauda_return_note := null; end if;
  return new;
end;
$$;
drop trigger if exists ticket_sauda_approval_reset on public.weighbridge_tickets;
-- Runs after ticket_po_lines_sync (alphabetical order).
create trigger ticket_sauda_approval_reset before update on public.weighbridge_tickets
  for each row execute function public.ticket_sauda_approval_reset();

-- PO / SO picked on the weighing screen, by the operator who has just saved the ticket: no approval needed.
create or replace function public.set_sauda_at_weighing(p_ticket uuid, p_kind text, p_line uuid, p_party uuid default null, p_broker uuid default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  perform public.require_role('weighbridge_operator', 'admin', 'management');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.created_by is distinct from auth.uid() or t.created_at < now() - interval '15 minutes'
     or t.po_line_id is not null or t.so_line_id is not null or t.sauda_return_note is not null then
    raise exception 'The weighing of RST % is already saved. Use Assign sauda.', t.rst;
  end if;
  if p_kind = 'so' then
    perform public.set_ticket_sale(p_ticket, p_line);
  else
    perform public.set_ticket_saudas(p_ticket, p_party, p_broker, array[p_line]);
  end if;
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Sauda picked at weighing', true);
  update public.weighbridge_tickets set sauda_approved_at = now(), sauda_approved_by = null where id = p_ticket;
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- p_line is the sauda the accountant saw, so a change made meanwhile is never approved unseen.
create or replace function public.approve_ticket_sauda(p_ticket uuid, p_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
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
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Sauda approved', true);
  update public.weighbridge_tickets set sauda_approved_at = now(), sauda_approved_by = auth.uid(), sauda_return_note = null where id = p_ticket;
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- Send back: the PO / SO comes off and the truck waits in Assign sauda again, with the reason.
create or replace function public.return_ticket_sauda(p_ticket uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  perform public.require_role('accountant', 'admin', 'management');
  if nullif(btrim(p_reason), '') is null then raise exception 'Write why the sauda is sent back.'; end if;
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status <> 'awaiting_qc' then raise exception 'QC has already started on RST %; the sauda cannot be sent back.', t.rst; end if;
  if coalesce(t.po_line_id, t.so_line_id) is null then raise exception 'RST % has no PO or SO to send back.', t.rst; end if;
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Sauda sent back: ' || btrim(p_reason), true);
  -- The approval comes off first, so the reset trigger lets the sauda go.
  update public.weighbridge_tickets set sauda_approved_at = null, sauda_approved_by = null where id = p_ticket;
  update public.weighbridge_tickets set po_line_id = null, po_line_ids = null, so_line_id = null, sauda_return_note = btrim(p_reason) where id = p_ticket;
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- The accountant's list. Accounts cannot read weighbridge tickets, so this returns only what the approval needs.
create or replace function public.sauda_approvals(p_done boolean default false)
returns table (ticket_id uuid, rst integer, vehicle_no text, vehicle_type text, direction text, gross_kg numeric, tare_kg numeric, net_kg numeric,
               weighed_at timestamptz, line_id uuid, order_no text, more_orders integer, party text, broker text, variety text,
               rate_per_qtl numeric, remaining_kg numeric, approved_at timestamptz, approved_by text)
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
         t.sauda_approved_at, pr.full_name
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

-- ---------------------------------------------------------------------------
-- QC waits for it
-- ---------------------------------------------------------------------------
create or replace function public.qc_inbound_needs_sauda()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  if new.amends_id is not null then return new; end if;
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
  select * into t from public.weighbridge_tickets where id = new.ticket_id;
  if public.sauda_cleared(t.sauda_approved_at) then return new; end if;
  if t.so_line_id is null then
    raise exception 'RST % has no sales order yet. Assign it first (Weighbridge -> Assign sauda); then QC can start.', t.rst using errcode = 'P0001';
  end if;
  raise exception 'The sales order of RST % is waiting for the accountant''s approval; then QC can start.', t.rst using errcode = 'P0001';
end;
$$;
drop trigger if exists qc_outbound_needs_sauda on public.qc_outbound;
create trigger qc_outbound_needs_sauda before insert on public.qc_outbound
  for each row execute function public.qc_outbound_needs_sauda();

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
    and ((t.po_line_id is not null and public.sauda_cleared(t.sauda_approved_at)) or qi.id is not null or public.calc_setting('qc_needs_sauda', 1) = 0)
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
    and (qo.id is not null or public.sauda_cleared(t.sauda_approved_at))
    and (q.k = ''
         or t.rst::text = q.k
         or t.vehicle_key like '%' || q.k || '%'
         or (t.status in ('awaiting_qc', 'qc_in_progress')
             and exists (select 1 from public.sales_orders so where so.status = 'open' and (upper(so.so_no) = q.k or upper(so.so_no) = 'SO-' || q.k))))
  order by (t.status in ('awaiting_qc', 'qc_in_progress')) desc, t.weighed_at desc
  limit 30;
$$;

revoke execute on function public.purchase_qc_search(text) from public, anon;
revoke execute on function public.sales_qc_search(text) from public, anon;
revoke execute on function public.sauda_cleared(timestamptz) from public, anon;
revoke execute on function public.set_sauda_at_weighing(uuid, text, uuid, uuid, uuid) from public, anon;
revoke execute on function public.approve_ticket_sauda(uuid, uuid) from public, anon;
revoke execute on function public.return_ticket_sauda(uuid, text) from public, anon;
revoke execute on function public.sauda_approvals(boolean) from public, anon;
grant execute on function public.purchase_qc_search(text) to authenticated;
grant execute on function public.sales_qc_search(text) to authenticated;
grant execute on function public.sauda_cleared(timestamptz) to authenticated;
grant execute on function public.set_sauda_at_weighing(uuid, text, uuid, uuid, uuid) to authenticated;
grant execute on function public.approve_ticket_sauda(uuid, uuid) to authenticated;
grant execute on function public.return_ticket_sauda(uuid, text) to authenticated;
grant execute on function public.sauda_approvals(boolean) to authenticated;
