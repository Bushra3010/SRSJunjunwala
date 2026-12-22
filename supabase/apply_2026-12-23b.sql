-- Migration 20261223000050 (QC receiving line on the weighment slip). Run once in the Supabase SQL Editor.
begin;

-- ==== 20261223000050_weighment_slip_receiving.sql
-- Weighment slip: the purchase QC result as a receiving line (client, 23 Dec 2026).
--
-- The weighment slip printed from the ERP can carry the QC man's result under the weights:
-- party, broker, moisture, bags received / returned, bags accepted / rejected and the claim.
-- The weighbridge operator prints the slip but cannot read the QC tables, so this returns
-- the same object the weighbridge API sends (wb_receiving_json), for one ticket.
-- No rates or amounts payable, only the claim the QC man recorded.
create or replace function public.weighment_slip_receiving(p_ticket uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  t public.weighbridge_tickets;
begin
  perform public.require_role('admin', 'management', 'weighbridge_operator', 'qc_head', 'commercial');
  select * into t from public.weighbridge_tickets where id = p_ticket;
  if not found then return null; end if;
  return public.wb_receiving_json(t);
end;
$$;
revoke execute on function public.weighment_slip_receiving(uuid) from public, anon;
grant execute on function public.weighment_slip_receiving(uuid) to authenticated;

commit;
