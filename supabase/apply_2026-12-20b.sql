-- Apply to live: 2026-12-20. Migration 20261220000048 (weighment slip details).
begin;
-- Weighment slip printed from the ERP: the three things the old weighbridge slip
-- shows that the ticket did not store.
alter table public.weighbridge_tickets add column if not exists material text;
alter table public.weighbridge_tickets add column if not exists charges numeric(10, 2) check (charges >= 0);
alter table public.weighbridge_tickets add column if not exists second_weighed_at timestamptz;

-- The second weighing is stamped the moment the missing weight is filled in,
-- whichever screen or API does it.
create or replace function public.wb_stamp_second_weighing() returns trigger
language plpgsql as $$
begin
  if new.second_weighed_at is null
     and new.gross_kg is not null and new.tare_kg is not null
     and (old.gross_kg is null or old.tare_kg is null) then
    new.second_weighed_at := now();
  end if;
  return new;
end $$;

drop trigger if exists weighbridge_tickets_second_weighing on public.weighbridge_tickets;
create trigger weighbridge_tickets_second_weighing before update on public.weighbridge_tickets
  for each row execute function public.wb_stamp_second_weighing();
commit;
