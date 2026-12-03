-- =====================================================================
-- RESET TEST DATA — SRS Overseas Factory ERP
-- =====================================================================
-- Clears every test transaction so the whole flow can be tested end to end.
-- Run it in the Supabase SQL editor on the project the app points at.
--
-- THIS CANNOT BE UNDONE. Take a backup first (Supabase → Database → Backups).
--
-- KEPT: plant, production equipment, calc settings, moisture slabs,
--       purchase deduction types, rice grades, Tally settings, user accounts,
--       weighbridge machines (API keys), labour work types and rates.
-- GONE: every truck, QC entry, purchase slip, payment, stock movement,
--       production batch, purchase/sales order and RST cycle.
--
-- Sections C (master data), D (audit log) and E (counters) are optional —
-- comment out any you want to keep.
-- =====================================================================

begin;

-- The tables below are protected against deletes. Three guards take an escape
-- flag; the two production ones take none, so their triggers come off for this
-- transaction and go back on at the end.
--   app.admin_delete -> stock_movements, payments, purchase_slip_sends,
--                       tally_exported, tally_exports
--   app.via_rpc      -> weighbridge_tickets, labour_entries, labour_payments
--   no escape        -> production_batches, batch_inputs, batch_events,
--                       batch_quantity_ledger, milling_stage_events,
--                       production_faults  (production_write_guard refuses
--                       every DELETE, with no flag to let it through)
select set_config('app.admin_delete', 'on', true);
select set_config('app.via_rpc', 'on', true);
select set_config('app.reason', 'Test-data reset before end-to-end testing', true);

alter table public.production_batches     disable trigger production_batches_guard;
alter table public.batch_inputs           disable trigger batch_inputs_guard;
alter table public.milling_stage_events   disable trigger milling_stage_events_guard;
alter table public.production_faults      disable trigger production_faults_guard;
alter table public.batch_events           disable trigger batch_events_append_only;
alter table public.batch_quantity_ledger  disable trigger batch_quantity_ledger_append_only;

-- ---------------------------------------------------------------------
-- A. Transactions — slips, money, stock, production, QC, trucks, orders
-- ---------------------------------------------------------------------
delete from public.qc_voice_notes;   -- audio files in the qc-voice bucket go via Storage
delete from public.labour_payments;
delete from public.labour_entries;

delete from public.purchase_slip_sends;
delete from public.purchase_slip_lines;
delete from public.purchase_slips;

delete from public.payments;

delete from public.stock_movements;

delete from public.batch_quantity_ledger;
delete from public.batch_inputs;
delete from public.batch_events;
delete from public.milling_stage_events;
delete from public.production_faults;
delete from public.production_batches;

delete from public.qc_inbound_po_alloc;
delete from public.transport_trips;        -- one per posted sales dispatch
delete from public.qc_outbound_lines;
delete from public.qc_outbound;
delete from public.qc_inbound_lines;
delete from public.qc_inbound;

delete from public.weighbridge_live;
delete from public.weighbridge_tickets;

delete from public.so_lines;
delete from public.sales_orders;
delete from public.po_lines;
delete from public.purchase_orders;

delete from public.rst_cycles;

-- ---------------------------------------------------------------------
-- B. Tally export history (nothing was exported yet, kept here for reruns)
-- ---------------------------------------------------------------------
delete from public.tally_exported;
delete from public.tally_exports;
delete from public.voucher_overrides;

-- ---------------------------------------------------------------------
-- C. Master data the client asked to clear — varieties, parties,
--    brokers, locations. Comment this block out to keep them.
--    Nothing else points at them once section A has run.
-- ---------------------------------------------------------------------
delete from public.variety_output_standards;
delete from public.variety_slip_params;
delete from public.labour_gangs;

delete from public.varieties;
delete from public.brokers;
delete from public.parties;
delete from public.locations;

-- ---------------------------------------------------------------------
-- D. Audit log of the test period. Comment out to keep the history.
-- ---------------------------------------------------------------------
delete from public.audit_log;

-- ---------------------------------------------------------------------
-- E. Counters back to 1, so the first real entry is PID-000001,
--    PS-00001, RCV-2026-00001 and so on.
-- ---------------------------------------------------------------------
alter sequence public.pid_seq restart with 1;
alter sequence public.purchase_slip_seq restart with 1;
alter sequence public.po_no_seq restart with 1;
alter sequence public.so_no_seq restart with 1;
alter sequence public.payment_no_seq restart with 1;
alter sequence public.receipt_no_seq restart with 1;
alter sequence public.dispatch_no_seq restart with 1;
alter sequence public.lot_seq restart with 1;
alter sequence public.tally_export_seq restart with 1;
alter sequence public.labour_entry_seq restart with 1;
alter sequence public.labour_payment_seq restart with 1;
alter sequence public.transport_trip_seq restart with 1;
delete from public.batch_counters;

-- ---------------------------------------------------------------------
-- Guards back on
-- ---------------------------------------------------------------------
alter table public.production_batches     enable trigger production_batches_guard;
alter table public.batch_inputs           enable trigger batch_inputs_guard;
alter table public.milling_stage_events   enable trigger milling_stage_events_guard;
alter table public.production_faults      enable trigger production_faults_guard;
alter table public.batch_events           enable trigger batch_events_append_only;
alter table public.batch_quantity_ledger  enable trigger batch_quantity_ledger_append_only;

-- ---------------------------------------------------------------------
-- What is left
-- ---------------------------------------------------------------------
select 'weighbridge_tickets' as t, count(*) from public.weighbridge_tickets
union all select 'qc_inbound', count(*) from public.qc_inbound
union all select 'purchase_slips', count(*) from public.purchase_slips
union all select 'stock_movements', count(*) from public.stock_movements
union all select 'production_batches', count(*) from public.production_batches
union all select 'purchase_orders', count(*) from public.purchase_orders
union all select 'sales_orders', count(*) from public.sales_orders
union all select 'rst_cycles', count(*) from public.rst_cycles
union all select 'varieties', count(*) from public.varieties
union all select 'parties', count(*) from public.parties
union all select 'brokers', count(*) from public.brokers
union all select 'locations', count(*) from public.locations
union all select 'labour_entries', count(*) from public.labour_entries
union all select 'qc_voice_notes', count(*) from public.qc_voice_notes
union all select 'weighbridge_devices (kept)', count(*) from public.weighbridge_devices
union all select 'labour_work_types (kept)', count(*) from public.labour_work_types
union all select 'plants (kept)', count(*) from public.plants
union all select 'production_equipment (kept)', count(*) from public.production_equipment
union all select 'rice_grades (kept)', count(*) from public.rice_grades
union all select 'profiles (kept)', count(*) from public.profiles
order by 1;

-- Check the numbers above, then:
commit;
-- rollback;   -- use this instead if anything looks wrong
