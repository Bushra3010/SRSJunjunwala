-- One-off clean-up before the client's full test run (20 Dec 2026). NOT a migration: run once on
-- live, after cleanup_2026-12-20_clear_truck_data.sql.
--
-- Deletes all purchase orders, sales orders, labour entries and payments, all production records
-- and all stock entries, so the flow paddy in → production → dispatch can be tried from a clean
-- start. Keeps parties, brokers, varieties, users, labour gangs / work types / rates, settings,
-- the store room and the audit log. PO, SO, labour, payment and batch numbers start again.
--
-- All or nothing: if anything fails, nothing is deleted.

begin;

do $$
begin
  if exists (select 1 from public.weighbridge_tickets) then
    raise exception 'Trucks are still in the system; run the truck clean-up first. Nothing deleted.';
  end if;
end;
$$;

-- These tables refuse deletes ("no delete" locks, admin-only edits). Switch their own triggers
-- off for this transaction only; foreign keys still check every row.
alter table public.purchase_orders disable trigger user;
alter table public.po_lines disable trigger user;
alter table public.sales_orders disable trigger user;
alter table public.so_lines disable trigger user;
alter table public.labour_entries disable trigger user;
alter table public.labour_payments disable trigger user;
alter table public.payments disable trigger user;
alter table public.tally_exported disable trigger user;
alter table public.tally_exports disable trigger user;
alter table public.stock_movements disable trigger user;
alter table public.production_batches disable trigger user;
alter table public.batch_inputs disable trigger user;
alter table public.batch_events disable trigger user;
alter table public.batch_quantity_ledger disable trigger user;
alter table public.milling_stage_events disable trigger user;
alter table public.production_faults disable trigger user;

insert into public.audit_log (table_name, action, reason, new_data)
select 'purchase_orders', 'DELETE', 'Clean-up for full test run: orders, labour, production, payments cleared (client request, 20 Dec 2026)',
       jsonb_build_object(
         'purchase_orders', (select count(*) from public.purchase_orders),
         'sales_orders', (select count(*) from public.sales_orders),
         'labour_entries', (select count(*) from public.labour_entries),
         'labour_payments', (select count(*) from public.labour_payments),
         'payments', (select count(*) from public.payments),
         'production_batches', (select count(*) from public.production_batches),
         'stock_movements', (select count(*) from public.stock_movements));

delete from public.production_faults;
delete from public.milling_stage_events;
delete from public.batch_quantity_ledger;
delete from public.batch_events;
delete from public.batch_inputs;
delete from public.production_batches;
delete from public.batch_counters;
update public.stock_movements set reverses_id = null where reverses_id is not null;
delete from public.stock_movements;
delete from public.labour_entries;
delete from public.labour_payments;
delete from public.tally_exported;
delete from public.tally_exports;
delete from public.voucher_overrides;
delete from public.payments;
delete from public.so_lines;
delete from public.sales_orders;
delete from public.po_lines;
delete from public.purchase_orders;

alter table public.purchase_orders enable trigger user;
alter table public.po_lines enable trigger user;
alter table public.sales_orders enable trigger user;
alter table public.so_lines enable trigger user;
alter table public.labour_entries enable trigger user;
alter table public.labour_payments enable trigger user;
alter table public.payments enable trigger user;
alter table public.tally_exported enable trigger user;
alter table public.tally_exports enable trigger user;
alter table public.stock_movements enable trigger user;
alter table public.production_batches enable trigger user;
alter table public.batch_inputs enable trigger user;
alter table public.batch_events enable trigger user;
alter table public.batch_quantity_ledger enable trigger user;
alter table public.milling_stage_events enable trigger user;
alter table public.production_faults enable trigger user;

-- Numbers start again: PO-1, SO-1, labour entry / payment, supplier payment.
alter sequence public.po_no_seq restart with 1;
alter sequence public.so_no_seq restart with 1;
alter sequence public.labour_entry_seq restart;
alter sequence public.labour_payment_seq restart;
alter sequence public.payment_no_seq restart;
alter sequence public.receipt_no_seq restart;
alter sequence public.tally_export_seq restart;

select
  (select count(*) from public.purchase_orders) as pos_left,
  (select count(*) from public.sales_orders) as sos_left,
  (select count(*) from public.labour_entries) + (select count(*) from public.labour_payments) as labour_left,
  (select count(*) from public.production_batches) as production_left,
  (select count(*) from public.payments) as payments_left,
  (select count(*) from public.stock_movements) as stock_left,
  (select count(*) from public.parties) as parties_kept,
  (select count(*) from public.brokers) as brokers_kept;

commit;
