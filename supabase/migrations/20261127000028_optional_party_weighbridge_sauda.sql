-- Weighbridge operator screen and optional party / broker (client, 27 Nov 2026).
--
-- Flow: the weighbridge machine sends the truck in -> the operator picks the RST, the broker
-- and the variety -> the ERP lists the open POs of that broker for that variety -> the
-- operator picks the PO -> QC follows.
--
-- * Party and broker are optional on a purchase order: a deal may have no broker, and the
--   party may not be known yet. The party can be filled in later on the PO or on the slip.
-- * No broker on the truck = no brokerage on the slip, also when the broker is removed
--   (or added / changed) later in Edit slip.

-- ---------------------------------------------------------------------------
-- 1. Party optional on a purchase order
-- ---------------------------------------------------------------------------
alter table public.purchase_orders alter column supplier_id drop not null;

-- ---------------------------------------------------------------------------
-- 2. Sauda at the weighbridge: the PO's party is taken when the PO has one
-- ---------------------------------------------------------------------------
create or replace function public.set_ticket_parties(p_ticket uuid, p_party uuid, p_broker uuid, p_po_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
  po public.purchase_orders;
  v_party uuid := p_party;
begin
  perform public.require_role('weighbridge_operator', 'admin', 'management');
  select * into t from public.weighbridge_tickets where id = p_ticket for update;
  if not found then raise exception 'Ticket not found'; end if;
  if t.status in ('posted', 'cancelled', 'duplicate') then
    raise exception 'Ticket % is %; the party cannot be changed here.', t.pid, t.status;
  end if;

  if p_po_line is not null then
    if t.direction = 'inbound' then
      select po_.* into po from public.po_lines pl join public.purchase_orders po_ on po_.id = pl.po_id where pl.id = p_po_line;
      if not found then raise exception 'That purchase order line was not found.'; end if;
      if po.status <> 'open' then raise exception 'Purchase order % is %, not open.', po.po_no, po.status; end if;
      if p_party is not null and po.supplier_id is not null and p_party <> po.supplier_id then
        raise exception 'Purchase order % belongs to another party.', po.po_no;
      end if;
      v_party := coalesce(p_party, po.supplier_id);
    elsif not exists (select 1 from public.so_lines where id = p_po_line) then
      raise exception 'That sales order line was not found.';
    end if;
  end if;

  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', 'Party / broker / sauda set at the weighbridge', true);
  update public.weighbridge_tickets
     set party_id = v_party, broker_id = p_broker, po_line_id = p_po_line
   where id = p_ticket;
  -- A QC entry on this truck that is not posted yet follows the ticket (a truck may be
  -- submitted before the party is known, so 'submitted' follows too).
  update public.qc_inbound
     set supplier_id = v_party, broker_id = p_broker
   where ticket_id = p_ticket and status in ('draft', 'submitted');
  perform set_config('app.via_rpc', 'off', true);
end;
$$;
revoke execute on function public.set_ticket_parties(uuid, uuid, uuid, uuid) from anon;

-- ---------------------------------------------------------------------------
-- 3. QC can be submitted while the party is not known yet
-- ---------------------------------------------------------------------------
create or replace function public.submit_qc_inbound(p_id uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  q public.qc_inbound;
  v_lines integer;
  v_bad integer;
begin
  perform public.require_role('qc_unloading', 'qc_head', 'admin');
  select * into q from public.qc_inbound where id = p_id for update;
  if not found then raise exception 'QC record not found'; end if;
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
         or (po.supplier_id is not null and q.supplier_id is not null and po.supplier_id <> q.supplier_id)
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

-- ---------------------------------------------------------------------------
-- 4. Brokerage follows the slip's broker
-- ---------------------------------------------------------------------------
-- No broker -> no brokerage line. A broker added or changed later -> the line is
-- added, or its rate moves to that broker's own rate (unless the amount was typed in).
create or replace function public.purchase_slip_broker_sync()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_prev text := coalesce(current_setting('app.via_rpc', true), 'off');
  d public.purchase_deduction_types;
  v_rate numeric;
begin
  perform set_config('app.via_rpc', 'on', true);
  if new.broker_id is null then
    delete from public.purchase_slip_lines where slip_id = new.id and basis = 'brokerage';
  else
    select * into d from public.purchase_deduction_types where basis = 'brokerage' order by sort_order limit 1;
    v_rate := coalesce((select nullif(commission_per_qtl, 0) from public.brokers where id = new.broker_id),
                       (new.params -> 'types' -> coalesce(d.code, 'brokerage') ->> 'value')::numeric,
                       d.value);
    if exists (select 1 from public.purchase_slip_lines where slip_id = new.id and basis = 'brokerage') then
      update public.purchase_slip_lines set rate = v_rate
      where slip_id = new.id and basis = 'brokerage' and not manual_amount;
    elsif d.code is not null and d.active then
      insert into public.purchase_slip_lines (slip_id, code, label, basis, rate, sort_order)
      values (new.id, d.code, d.label, 'brokerage', v_rate, d.sort_order);
    end if;
  end if;
  perform public.slip_recalc(new.id);
  perform set_config('app.via_rpc', v_prev, true);
  return new;
end;
$$;
revoke execute on function public.purchase_slip_broker_sync() from public, anon, authenticated;

drop trigger if exists purchase_slip_broker_sync on public.purchase_slips;
create trigger purchase_slip_broker_sync after update of broker_id on public.purchase_slips
  for each row when (old.broker_id is distinct from new.broker_id)
  execute function public.purchase_slip_broker_sync();

-- ---------------------------------------------------------------------------
-- 5. Open saudas for the weighbridge
-- ---------------------------------------------------------------------------
-- The weighbridge operator cannot read purchase / sales orders (they carry rates), so the
-- sauda dropdowns were empty for him. This gives the weighbridge exactly what it needs to
-- pick a sauda: open order lines with party, broker, variety and what is left. No rates.
create or replace function public.weighbridge_open_saudas(p_direction text default 'inbound')
returns table (line_id uuid, order_no text, party_id uuid, party text, broker_id uuid, broker text,
               variety_id uuid, variety text, ordered_kg numeric, remaining_kg numeric, order_date date)
language sql stable security definer set search_path = public as $$
  select l.id, po.po_no, po.supplier_id, pa.name, po.broker_id, br.name, l.variety_id, v.name,
         l.ordered_kg, b.remaining_kg, po.order_date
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
         l.ordered_kg, null::numeric, so.order_date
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
