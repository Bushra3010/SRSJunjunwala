-- Migration 20261202000037 (several POs per truck, allowance over the PO). Run once in the Supabase SQL Editor.
begin;

-- ==== 20261202000037_multi_po_per_truck.sql
-- Several POs for one truck, and an allowance over the PO (client, 2 Dec 2026).
--
-- Example: PO-1 has 100 q left, the truck's net is 130 q. The weighbridge operator picks
-- PO-1 and then PO-2: 100 q is taken from PO-1 at its rate and 30 q from PO-2 at its rate.
--
-- * The POs are filled in the order picked; each takes what it has left, the last one
--   takes the rest.
-- * Going over the last PO by up to the allowance (setting po_over_allowance_kg, default
--   10 q) is fine: the same rate applies.
-- * More than that: the slip is still built at the last PO's rate, but it is flagged for the
--   accountant with the reason, to check the rate before approving.
--
-- How much each PO got is kept in qc_inbound_po_alloc when the QC is posted. PO balances
-- (po_line_balances) are now taken from there.

insert into public.calc_settings (key, value, description) values
  ('po_over_allowance_kg', 1000, 'Purchase: a truck may go this many kg over its PO balance at the same rate; more flags the slip for the accountant')
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- 1. The POs picked for a truck, in order (po_line_id stays the first one)
-- ---------------------------------------------------------------------------
alter table public.weighbridge_tickets add column if not exists po_line_ids uuid[];
comment on column public.weighbridge_tickets.po_line_ids is
  'Purchase order lines picked for this truck, in the order they are filled. The first is po_line_id.';
-- Tickets change only through the ticket actions (wb_ticket_guard), so the backfill says so too.
select set_config('app.via_rpc', 'on', true), set_config('app.reason', 'Several POs per truck: PO list filled from the ticket''s PO', true);
update public.weighbridge_tickets set po_line_ids = array[po_line_id] where po_line_id is not null and po_line_ids is null;
select set_config('app.via_rpc', 'off', true);

-- Keeps the list in step with po_line_id when older code sets or clears po_line_id alone.
create or replace function public.ticket_po_lines_sync()
returns trigger language plpgsql as $$
begin
  if new.po_line_id is null then
    new.po_line_ids := null;
  elsif new.po_line_ids is null or cardinality(new.po_line_ids) = 0 or new.po_line_ids[1] <> new.po_line_id then
    new.po_line_ids := array[new.po_line_id];
  end if;
  return new;
end;
$$;
drop trigger if exists ticket_po_lines_sync on public.weighbridge_tickets;
create trigger ticket_po_lines_sync before insert or update of po_line_id, po_line_ids on public.weighbridge_tickets
  for each row execute function public.ticket_po_lines_sync();

-- ---------------------------------------------------------------------------
-- 2. Sauda at the weighbridge: one or more POs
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

  if v_lines is not null then
    if cardinality(v_lines) > 5 then raise exception 'Pick at most 5 POs for one truck.'; end if;
    if (select count(distinct x) from unnest(v_lines) x) <> cardinality(v_lines) then
      raise exception 'The same PO is picked twice.';
    end if;
    if t.direction = 'inbound' then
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
    else
      if cardinality(v_lines) > 1 then raise exception 'A sales truck takes one sales order.'; end if;
      if not exists (select 1 from public.so_lines where id = v_lines[1]) then
        raise exception 'That sales order line was not found.';
      end if;
    end if;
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

-- The one-PO form stays for the capture screen and older callers.
create or replace function public.set_ticket_parties(p_ticket uuid, p_party uuid, p_broker uuid, p_po_line uuid)
returns void language sql security definer set search_path = public as $$
  select public.set_ticket_saudas(p_ticket, p_party, p_broker, case when p_po_line is null then null else array[p_po_line] end);
$$;
revoke execute on function public.set_ticket_parties(uuid, uuid, uuid, uuid) from public, anon;
grant execute on function public.set_ticket_parties(uuid, uuid, uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. What each PO got from a posted truck
-- ---------------------------------------------------------------------------
create table if not exists public.qc_inbound_po_alloc (
  id uuid primary key default gen_random_uuid(),
  qc_id uuid not null references public.qc_inbound (id) on delete cascade,
  qc_line_id uuid not null references public.qc_inbound_lines (id) on delete cascade,
  po_line_id uuid not null references public.po_lines (id),
  seq integer not null,
  kg numeric(14, 2) not null check (kg >= 0),
  -- The part of kg above what the PO had left (only on the last PO of the truck).
  over_kg numeric(14, 2) not null default 0 check (over_kg >= 0),
  created_at timestamptz not null default now(),
  unique (qc_line_id, po_line_id)
);
create index if not exists qc_inbound_po_alloc_po_idx on public.qc_inbound_po_alloc (po_line_id);
create index if not exists qc_inbound_po_alloc_qc_idx on public.qc_inbound_po_alloc (qc_id);
alter table public.qc_inbound_po_alloc enable row level security;
drop policy if exists qc_inbound_po_alloc_read on public.qc_inbound_po_alloc;
create policy qc_inbound_po_alloc_read on public.qc_inbound_po_alloc for select to authenticated
  using (exists (select 1 from public.qc_inbound q where q.id = qc_id));
-- Written only by allocate_qc_po() (security definer).

-- Trucks posted before this change: the whole line went to its one PO.
insert into public.qc_inbound_po_alloc (qc_id, qc_line_id, po_line_id, seq, kg)
select l.qc_id, l.id, l.po_line_id, 1, coalesce(l.accepted_kg, 0)
from public.qc_inbound_lines l join public.qc_inbound q on q.id = l.qc_id
where q.status = 'posted' and l.po_line_id is not null
on conflict (qc_line_id, po_line_id) do nothing;

-- Fills the truck's POs in order. Each takes what it has left (net of other posted trucks);
-- the last one takes the rest, and what is beyond its balance is recorded as over_kg.
create or replace function public.allocate_qc_po(p_qc uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  q public.qc_inbound;
  t public.weighbridge_tickets;
  r record;
  v_list uuid[];
  v_left numeric;
  v_bal numeric;
  v_take numeric;
  n integer;
  i integer;
begin
  select * into q from public.qc_inbound where id = p_qc;
  select * into t from public.weighbridge_tickets where id = q.ticket_id;
  delete from public.qc_inbound_po_alloc where qc_id = p_qc;

  for r in select * from public.qc_inbound_lines where qc_id = p_qc and po_line_id is not null order by line_no loop
    -- The ticket's list when this line is on its first PO; only POs of the line's variety.
    if t.po_line_ids is not null and t.po_line_ids[1] = r.po_line_id then
      select array_agg(u.line_id order by u.i) into v_list
      from unnest(t.po_line_ids) with ordinality u(line_id, i)
      join public.po_lines pl on pl.id = u.line_id
      where pl.variety_id = r.variety_id;
    end if;
    if v_list is null or cardinality(v_list) = 0 then v_list := array[r.po_line_id]; end if;

    v_left := coalesce(r.accepted_kg, r.line_net_kg, 0);
    n := cardinality(v_list);
    for i in 1 .. n loop
      select pl.ordered_kg - coalesce((
               select sum(a.kg) from public.qc_inbound_po_alloc a join public.qc_inbound q2 on q2.id = a.qc_id
               where a.po_line_id = pl.id and q2.status = 'posted' and a.qc_id <> p_qc), 0)
             - coalesce((select sum(a.kg) from public.qc_inbound_po_alloc a where a.po_line_id = pl.id and a.qc_id = p_qc), 0)
        into v_bal
      from public.po_lines pl where pl.id = v_list[i];
      v_bal := greatest(0, coalesce(v_bal, 0));
      v_take := case when i < n then least(v_left, v_bal) else v_left end;
      if v_take > 0 or (i = n and v_left > 0) then
        insert into public.qc_inbound_po_alloc (qc_id, qc_line_id, po_line_id, seq, kg, over_kg)
        values (p_qc, r.id, v_list[i], i, v_take, case when i = n then greatest(0, v_take - v_bal) else 0 end);
      end if;
      v_left := v_left - v_take;
      exit when v_left <= 0;
    end loop;
    v_list := null;
  end loop;
end;
$$;
revoke execute on function public.allocate_qc_po(uuid) from public, anon, authenticated;

-- PO balances from the allocations (same columns as before).
create or replace view public.po_line_balances with (security_invoker = true) as
select
  l.id as po_line_id,
  l.po_id,
  l.line_no,
  l.variety_id,
  l.ordered_kg,
  l.rate_per_qtl,
  coalesce((select sum(a.kg) from public.qc_inbound_po_alloc a join public.qc_inbound q on q.id = a.qc_id
            where a.po_line_id = l.id and q.status = 'posted'), 0)::numeric as accepted_kg,
  coalesce((select sum(ql.rejected_kg) from public.qc_inbound_lines ql join public.qc_inbound q on q.id = ql.qc_id
            where ql.po_line_id = l.id and q.status = 'posted'), 0)::numeric as rejected_kg,
  coalesce((select sum(ql.moisture_deduction_kg) from public.qc_inbound_lines ql join public.qc_inbound q on q.id = ql.qc_id
            where ql.po_line_id = l.id and q.status = 'posted'), 0)::numeric as moisture_deduction_kg,
  (select count(distinct q.id) from public.qc_inbound_lines ql join public.qc_inbound q on q.id = ql.qc_id
    where ql.po_line_id = l.id and q.status = 'submitted') as pending_receipts,
  l.ordered_kg - coalesce((select sum(a.kg) from public.qc_inbound_po_alloc a join public.qc_inbound q on q.id = a.qc_id
                           where a.po_line_id = l.id and q.status = 'posted'), 0)::numeric as remaining_kg
from public.po_lines l;

-- ---------------------------------------------------------------------------
-- 4. The slip: the split by PO, the blended rate, and the flag
-- ---------------------------------------------------------------------------
alter table public.purchase_slips add column if not exists po_split jsonb;
alter table public.purchase_slips add column if not exists flagged boolean not null default false;
alter table public.purchase_slips add column if not exists flag_reason text;
comment on column public.purchase_slips.po_split is 'How the truck was split over its POs: [{po_no, kg, rate, over_kg}].';
comment on column public.purchase_slips.flagged is 'Set when the truck went over its PO by more than the allowance; the accountant checks the rate.';

create or replace function public.slip_apply_po_split(p_slip uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  s public.purchase_slips;
  v_split jsonb;
  v_rate numeric;
  v_over numeric;
  v_allow numeric := public.calc_setting('po_over_allowance_kg', 1000);
  v_last record;
  v_prev text := coalesce(current_setting('app.via_rpc', true), 'off');
  fq text;
begin
  select * into s from public.purchase_slips where id = p_slip;
  if not found then return; end if;

  select jsonb_agg(jsonb_build_object('po_no', po.po_no, 'kg', a.kg, 'rate', pl.rate_per_qtl, 'over_kg', a.over_kg) order by l.line_no, a.seq),
         round(sum(a.kg * pl.rate_per_qtl) filter (where pl.rate_per_qtl is not null)
               / nullif(sum(a.kg) filter (where pl.rate_per_qtl is not null), 0), 2),
         coalesce(sum(a.over_kg), 0)
    into v_split, v_rate, v_over
  from public.qc_inbound_po_alloc a
  join public.qc_inbound_lines l on l.id = a.qc_line_id
  join public.po_lines pl on pl.id = a.po_line_id
  join public.purchase_orders po on po.id = pl.po_id
  where a.qc_id = s.qc_id;
  if v_split is null then return; end if;

  select po.po_no, pl.rate_per_qtl, a.kg, a.over_kg into v_last
  from public.qc_inbound_po_alloc a
  join public.qc_inbound_lines l on l.id = a.qc_line_id
  join public.po_lines pl on pl.id = a.po_line_id
  join public.purchase_orders po on po.id = pl.po_id
  where a.qc_id = s.qc_id and a.over_kg > 0
  order by a.over_kg desc limit 1;

  fq := 'FM999999990.00';
  perform set_config('app.via_rpc', 'on', true);
  update public.purchase_slips
     set po_split = v_split,
         rate_per_qtl = coalesce(v_rate, rate_per_qtl),
         flagged = v_over > v_allow,
         flag_reason = case when v_over > v_allow then format(
           '%s q over the PO balance (allowance %s q): %s had %s q left and took %s q. Charged at %s''s rate ₹%s/q for now; check the rate before approving.',
           to_char(v_over / 100, fq), to_char(v_allow / 100, fq), v_last.po_no,
           to_char(greatest(0, v_last.kg - v_last.over_kg) / 100, fq), to_char(v_last.kg / 100, fq),
           v_last.po_no, coalesce(v_last.rate_per_qtl::text, '—')) end
   where id = p_slip;
  perform set_config('app.via_rpc', v_prev, true);
end;
$$;
revoke execute on function public.slip_apply_po_split(uuid) from public, anon, authenticated;

-- Runs right after the slip row is made, before create_purchase_slip() works out the
-- deduction lines and amounts, so the amount uses the blended rate.
create or replace function public.purchase_slip_po_split_trigger()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform public.slip_apply_po_split(new.id);
  return null;
end;
$$;
drop trigger if exists purchase_slip_po_split on public.purchase_slips;
create trigger purchase_slip_po_split after insert on public.purchase_slips
  for each row execute function public.purchase_slip_po_split_trigger();

-- Posting: fill the POs first, then build the slip.
create or replace function public.qc_inbound_slip_trigger()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'posted' and old.status is distinct from 'posted' then
    perform public.allocate_qc_po(new.id);
    -- A problem building the slip must never stop the QC from posting; the accountant can rebuild it.
    begin
      perform public.create_purchase_slip(new.id);
    exception when others then
      raise warning 'Purchase slip not built for QC %: %', new.pid, sqlerrm;
    end;
  elsif new.status = 'reversed' and old.status = 'posted' then
    perform set_config('app.via_rpc', 'on', true);
    update public.purchase_slips
    set status = 'cancelled', cancel_reason = 'QC reversed: ' || coalesce(new.reversal_reason, '')
    where qc_id = new.id and status <> 'cancelled';
  end if;
  return new;
end;
$$;

-- Slips already built get their split for display only: their rate, amounts and status
-- are left exactly as they are, and they are never flagged.
do $$
begin
  perform set_config('app.via_rpc', 'on', true);
  update public.purchase_slips s
     set po_split = x.split
    from (
      select a.qc_id,
             jsonb_agg(jsonb_build_object('po_no', po.po_no, 'kg', a.kg, 'rate', pl.rate_per_qtl, 'over_kg', a.over_kg) order by l.line_no, a.seq) as split
      from public.qc_inbound_po_alloc a
      join public.qc_inbound_lines l on l.id = a.qc_line_id
      join public.po_lines pl on pl.id = a.po_line_id
      join public.purchase_orders po on po.id = pl.po_id
      group by a.qc_id) x
   where x.qc_id = s.qc_id and s.po_split is null;
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

commit;
