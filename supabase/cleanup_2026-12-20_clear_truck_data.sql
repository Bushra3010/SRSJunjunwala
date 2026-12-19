-- One-off clean-up before go-live (client, 20 Dec 2026). NOT a migration: run once on live.
--
-- Deletes every truck (weighbridge ticket) and everything that came from it: purchase and
-- sales QC, purchase slips, transport entries, stock entries from trucks, and the labour
-- wages made from unloading / loading. Keeps purchase orders, sales orders, parties,
-- brokers, varieties, users, settings and payments (a payment linked to a deleted slip is
-- kept and simply no longer linked). Truck-side numbering starts again: dispatch no.,
-- lot no., purchase slip no., transport no. (TR-00001), labour entry no.
--
-- All or nothing: if anything fails, nothing is deleted.

begin;

-- Production made from truck paddy would point at QC lines; stop rather than break it.
do $$
begin
  if exists (select 1 from public.production_batches where source_qc_line_id is not null) then
    raise exception 'Production batches use paddy from these trucks; clean-up stopped, nothing deleted.';
  end if;
end;
$$;

-- These tables refuse deletes ("no delete" locks and audit). Switch their own triggers off
-- for this transaction only; foreign keys still check every row.
alter table public.weighbridge_tickets disable trigger user;
alter table public.qc_inbound disable trigger user;
alter table public.qc_inbound_lines disable trigger user;
alter table public.qc_outbound disable trigger user;
alter table public.qc_outbound_lines disable trigger user;
alter table public.purchase_slips disable trigger user;
alter table public.purchase_slip_lines disable trigger user;
alter table public.purchase_slip_sends disable trigger user;
alter table public.stock_movements disable trigger user;
alter table public.transport_trips disable trigger user;
alter table public.labour_entries disable trigger user;

insert into public.audit_log (table_name, action, reason, new_data)
select 'weighbridge_tickets', 'DELETE', 'Go-live clean-up: all truck data cleared (client request, 20 Dec 2026)',
       jsonb_build_object(
         'tickets', (select count(*) from public.weighbridge_tickets),
         'qc_inbound', (select count(*) from public.qc_inbound),
         'qc_outbound', (select count(*) from public.qc_outbound),
         'purchase_slips', (select count(*) from public.purchase_slips),
         'transport_trips', (select count(*) from public.transport_trips),
         'stock_movements', (select count(*) from public.stock_movements where reference_type in ('qc_inbound', 'qc_outbound')),
         'labour_entries', (select count(*) from public.labour_entries where source <> 'manual'));

delete from public.purchase_slip_sends;
delete from public.purchase_slip_lines;
delete from public.purchase_slips;
delete from public.transport_trips;
delete from public.voucher_overrides;
delete from public.stock_movements where reference_type in ('qc_inbound', 'qc_outbound');
delete from public.qc_inbound_po_alloc;
delete from public.qc_voice_notes;
delete from public.qc_inbound_lines;
delete from public.qc_outbound_lines;
update public.qc_inbound set amends_id = null where amends_id is not null;
update public.qc_outbound set amends_id = null where amends_id is not null;
delete from public.qc_inbound;
delete from public.qc_outbound;
delete from public.labour_entries where source <> 'manual';
update public.weighbridge_tickets set duplicate_of = null where duplicate_of is not null;
delete from public.weighbridge_tickets;
delete from public.weighbridge_live;

alter table public.weighbridge_tickets enable trigger user;
alter table public.qc_inbound enable trigger user;
alter table public.qc_inbound_lines enable trigger user;
alter table public.qc_outbound enable trigger user;
alter table public.qc_outbound_lines enable trigger user;
alter table public.purchase_slips enable trigger user;
alter table public.purchase_slip_lines enable trigger user;
alter table public.purchase_slip_sends enable trigger user;
alter table public.stock_movements enable trigger user;
alter table public.transport_trips enable trigger user;
alter table public.labour_entries enable trigger user;

-- Truck-side numbers start again.
alter sequence public.dispatch_no_seq restart;
alter sequence public.lot_seq restart;
alter sequence public.purchase_slip_seq restart;
alter sequence public.transport_trip_seq restart;
do $$
begin
  if not exists (select 1 from public.labour_entries) then
    execute 'alter sequence public.labour_entry_seq restart';
  end if;
end;
$$;

select
  (select count(*) from public.weighbridge_tickets) as tickets_left,
  (select count(*) from public.qc_inbound) + (select count(*) from public.qc_outbound) as qc_left,
  (select count(*) from public.purchase_slips) as slips_left,
  (select count(*) from public.transport_trips) as trips_left,
  (select count(*) from public.stock_movements) as stock_entries_left,
  (select count(*) from public.purchase_orders) as pos_kept,
  (select count(*) from public.sales_orders) as sos_kept,
  (select count(*) from public.payments) as payments_kept;

commit;
