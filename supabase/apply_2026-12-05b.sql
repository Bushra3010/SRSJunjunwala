-- Apply on live: migration 042 (no PO deduction approval). Run once in the Supabase SQL Editor.
begin;
-- No accountant approval of the PO deduction after QC posting (client, 5 Dec 2026).
--
-- Until now a truck on a vehicle PO ("3 trali @2200") waited after QC posting until the
-- accountant clicked "Approve PO deduction", and its slip could not be approved before that.
-- Now the truck takes its vehicle off the PO as soon as QC posts; nothing waits.
-- "Wrong PO? Move this truck to another PO" on the slip stays.
--
-- Setting po_deduction_approval: 0 = off (the default now), 1 = the accountant approves again.

insert into public.calc_settings (key, value, description) values
  ('po_deduction_approval', 0, 'Vehicle POs: 1 = the accountant approves each truck''s PO deduction before the slip can be approved; 0 = no approval, the vehicle comes off the PO when QC posts')
on conflict (key) do nothing;

create or replace function public.po_alloc_approval_setting()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if public.calc_setting('po_deduction_approval', 0) = 0 then
    new.needs_approval := false;
  end if;
  return new;
end;
$$;
drop trigger if exists po_alloc_approval_setting on public.qc_inbound_po_alloc;
create trigger po_alloc_approval_setting before insert on public.qc_inbound_po_alloc
  for each row execute function public.po_alloc_approval_setting();

-- Deductions still waiting today no longer wait.
update public.qc_inbound_po_alloc set needs_approval = false
 where needs_approval and approved_at is null and public.calc_setting('po_deduction_approval', 0) = 0;
commit;
