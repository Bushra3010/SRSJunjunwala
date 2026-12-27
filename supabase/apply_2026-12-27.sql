-- Migration 20261227000057: party of the truck, every sauda to the accountant, bulk approval.
-- Needs apply_2026-12-26.sql first. Run once in the Supabase SQL Editor.
begin;

-- Party of the truck, and every sauda to the accountant (client, 27 Dec 2026).
--
--  * After picking the PO the operator may enter the party when the PO has none, or when the truck
--    comes from another party than the PO's. The truck, its QC entry and its slip carry that party.
--  * A PO / SO picked on the weighing screen also goes to the accountant's list. QC does not wait for it.
--  * The accountant approves many trucks at once.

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

-- Picked on the weighing screen: only at weighing, by the operator who saved the ticket. The accountant approves it later.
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
end;
$$;

create or replace function public.submit_qc_inbound(p_id uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  q public.qc_inbound;
  t public.weighbridge_tickets;
  v_lines integer;
  v_bad integer;
begin
  perform public.require_role('qc_unloading', 'qc_head', 'admin');
  select * into q from public.qc_inbound where id = p_id for update;
  if not found then raise exception 'QC record not found'; end if;
  select * into t from public.weighbridge_tickets where id = q.ticket_id;
  if q.status <> 'draft' then raise exception 'Only drafts can be submitted (current: %)', q.status; end if;
  if public.has_role('qc_unloading') and not public.has_role('qc_head', 'admin') and q.qc_user <> auth.uid() then
    raise exception 'This QC record is assigned to another operator';
  end if;
  -- The party is optional (it may not be known yet); the accountant fills it in on the slip.
  if q.location_id is null then raise exception 'Unloading location is required'; end if;

  select count(*) into v_lines from public.qc_inbound_lines where qc_id = p_id;
  if v_lines = 0 then raise exception 'Add at least one variety line'; end if;

  select count(*) into v_bad
  from public.qc_inbound_lines ql
  join public.po_lines pl on pl.id = ql.po_line_id
  join public.purchase_orders po on po.id = pl.po_id
  where ql.qc_id = p_id
    and (pl.variety_id <> ql.variety_id
         or (po.supplier_id is not null and q.supplier_id is not null and po.supplier_id <> q.supplier_id
             -- The truck's own PO: its party may differ from the PO's.
             and not coalesce(pl.id = any (coalesce(t.po_line_ids, array[t.po_line_id])), false))
         or po.status <> 'open');
  if v_bad > 0 then
    raise exception 'A linked PO line does not match the variety/party or the PO is not open';
  end if;

  perform set_config('app.via_rpc', 'on', true);
  update public.qc_inbound set status = 'submitted', submitted_at = now() where id = p_id;
  perform public.set_ticket_status(q.ticket_id, 'submitted');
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
    -- Party and broker come from the new PO. A party the operator gave the truck itself (the old PO had none, or another) stays.
    select po.supplier_id, po.broker_id into v_old_party, v_old_broker from public.po_lines pl join public.purchase_orders po on po.id = pl.po_id where pl.id = t.po_line_id;
    perform public.set_ticket_saudas(p_ticket,
      coalesce(case when t.direction = 'inbound' and t.party_id is distinct from v_old_party then t.party_id end, o.supplier_id),
      coalesce(o.broker_id, case when v_old_broker is null then t.broker_id end), array[p_line]);
  end if;
  perform public.approve_ticket_sauda(p_ticket, p_line);
end;
$$;

-- Each truck on its own: one that cannot be approved does not hold up the others.
-- p_items: [{"ticket": uuid, "line": uuid}], the sauda being the one the accountant saw.
create or replace function public.approve_ticket_saudas(p_items jsonb)
returns table (rst integer, error text) language plpgsql security definer set search_path = public as $$
declare
  i record;
begin
  perform public.require_role('accountant', 'admin', 'management');
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then raise exception 'Tick at least one truck.'; end if;
  if jsonb_array_length(p_items) > 200 then raise exception 'Approve at most 200 trucks at a time.'; end if;
  for i in select x.ticket, x.line from jsonb_to_recordset(p_items) as x(ticket uuid, line uuid) loop
    rst := (select w.rst from public.weighbridge_tickets w where w.id = i.ticket);
    error := null;
    begin
      perform public.approve_ticket_sauda(i.ticket, i.line);
    exception when raise_exception or insufficient_privilege or check_violation then
      error := sqlerrm;
    end;
    return next;
  end loop;
end;
$$;
revoke execute on function public.approve_ticket_saudas(jsonb) from public, anon;
grant execute on function public.approve_ticket_saudas(jsonb) to authenticated;

notify pgrst, 'reload schema';

commit;
