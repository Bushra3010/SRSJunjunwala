-- Dashboard: trucks weighed / unloaded, net weight unloaded and paddy in the unloading area
-- (client, 1 Dec 2026).
--
-- * Trucks weighed: purchase (inbound) tickets, not cancelled or duplicate, by weighing time.
-- * Trucks unloaded: purchase QC posted (the truck is unloaded and weighed out).
-- * Net weight unloaded: the weighbridge net of those trucks, split by variety (QC lines)
--   and the godown the QC put it in. Today (India time) and in total.
-- * Paddy in the unloading area: on-hand stock now at yard and raw-store locations.

create or replace function public.unloading_dashboard()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  perform public.require_role('admin', 'management', 'qc_head', 'weighbridge_operator', 'commercial', 'qc_unloading');
  return jsonb_build_object(
    'today', v_today,
    'trucks_weighed', (
      select jsonb_build_object(
        'today', count(*) filter (where (t.weighed_at at time zone 'Asia/Kolkata')::date = v_today),
        'total', count(*))
      from public.weighbridge_tickets t
      where t.direction = 'inbound' and t.status not in ('cancelled', 'duplicate')),
    'trucks_unloaded', (
      select jsonb_build_object(
        'today', count(*) filter (where (q.posted_at at time zone 'Asia/Kolkata')::date = v_today),
        'total', count(*))
      from public.qc_inbound q where q.status = 'posted'),
    'net_unloaded_kg', (
      select jsonb_build_object(
        'today', coalesce(sum(l.line_net_kg) filter (where (q.posted_at at time zone 'Asia/Kolkata')::date = v_today), 0),
        'total', coalesce(sum(l.line_net_kg), 0))
      from public.qc_inbound q join public.qc_inbound_lines l on l.qc_id = q.id
      where q.status = 'posted'),
    'unloaded_by_location', coalesce((
      select jsonb_agg(jsonb_build_object('location', x.location, 'variety', x.variety, 'today_kg', x.today_kg, 'total_kg', x.total_kg)
                       order by x.location, x.variety)
      from (
        select coalesce(lo.name, 'No location') as location, v.name as variety,
               coalesce(sum(l.line_net_kg) filter (where (q.posted_at at time zone 'Asia/Kolkata')::date = v_today), 0) as today_kg,
               coalesce(sum(l.line_net_kg), 0) as total_kg
        from public.qc_inbound q
        join public.qc_inbound_lines l on l.qc_id = q.id
        join public.varieties v on v.id = l.variety_id
        left join public.locations lo on lo.id = q.location_id
        where q.status = 'posted'
        group by 1, 2) x), '[]'::jsonb),
    'unloading_area', coalesce((
      select jsonb_agg(jsonb_build_object('location', x.location, 'variety', x.variety, 'kg', x.kg) order by x.location, x.variety)
      from (
        select lo.name as location, v.name as variety, sum(b.on_hand_kg) as kg
        from public.stock_balances b
        join public.locations lo on lo.id = b.location_id
        join public.varieties v on v.id = b.variety_id
        where lo.kind in ('yard', 'raw_store')
        group by 1, 2
        having sum(b.on_hand_kg) > 0) x), '[]'::jsonb));
end;
$$;
revoke execute on function public.unloading_dashboard() from public, anon;
grant execute on function public.unloading_dashboard() to authenticated;
