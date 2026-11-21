-- Sales entry by QC (client, 22 Nov 2026).
--
-- The loading QC man works on a phone at the loading point. He picks the sauda
-- (SO), which fills in the customer and the variety, records the driver's
-- number, the border, the grain readings taken on the spot (moisture, broken,
-- kett, length) and the loading weight, then sends the loading details to the
-- mill's WhatsApp group.
--
-- The loading weight is what was actually loaded, counted from the bags. It is
-- deliberately NOT the weighbridge net: the two are compared afterwards and a
-- difference beyond the tolerance (dispatch_weight_tolerance_pct) is a warning.

-- The loading details name the broker, and a sales order had no broker field
-- (only purchase orders did). Nullable: a direct sale has no broker.
alter table public.sales_orders add column if not exists broker_id uuid references public.brokers (id);

alter table public.qc_outbound add column if not exists border text;
alter table public.qc_outbound add column if not exists loading_weight_kg numeric(14, 2)
  check (loading_weight_kg is null or loading_weight_kg >= 0);
comment on column public.qc_outbound.loading_weight_kg is
  'Weight actually loaded, from the bags. Compared with the weighbridge net; never replaces it.';
comment on column public.qc_outbound.border is
  'Border / checkpost the lorry leaves by, as told to the QC man at loading.';

-- Readings taken at the loading point, per variety on the lorry.
alter table public.qc_outbound_lines add column if not exists moisture_pct numeric(5, 2)
  check (moisture_pct is null or moisture_pct between 0 and 60);
alter table public.qc_outbound_lines add column if not exists broken_pct numeric(5, 2)
  check (broken_pct is null or broken_pct between 0 and 100);
alter table public.qc_outbound_lines add column if not exists kett_value numeric(6, 2)
  check (kett_value is null or kett_value >= 0);
alter table public.qc_outbound_lines add column if not exists length_mm numeric(6, 2)
  check (length_mm is null or length_mm >= 0);
comment on column public.qc_outbound_lines.kett_value is 'Kett meter reading (whiteness / milling degree).';
comment on column public.qc_outbound_lines.length_mm is 'Average grain length in millimetres.';

-- Where the loading details go: MILL_GROUP_PHONE on the server. A WhatsApp group
-- cannot be messaged by the Cloud API, so the app opens the message ready to
-- send against that number, and the QC man forwards it into the mill group.

-- ---------------------------------------------------------------------------
-- Finding the lorry to load
-- ---------------------------------------------------------------------------
-- Mirrors purchase_qc_search for the outbound side. An outbound lorry is
-- weighed tare first and comes back for its gross after loading, so a ticket
-- with only one weight is normal and must still be findable.
create or replace function public.sales_qc_search(p_query text)
returns table (ticket_id uuid, rst integer, vehicle_no text, vehicle_type text, gross_kg numeric, tare_kg numeric, net_kg numeric,
               weighed_at timestamptz, ticket_status text, qc_id uuid, qc_status text, so_no text, party text)
language sql stable security definer set search_path = public as $$
  with q as (select upper(regexp_replace(coalesce(p_query, ''), '\s', '', 'g')) as k)
  select t.id, t.rst, t.vehicle_no, t.vehicle_type, t.gross_kg, t.tare_kg, t.net_kg, t.weighed_at, t.status::text,
         qo.id, qo.status::text,
         (select so.so_no from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
          join public.sales_orders so on so.id = sl.so_id where l.qc_id = qo.id order by l.line_no limit 1),
         (select p.name from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
          join public.sales_orders so on so.id = sl.so_id join public.parties p on p.id = so.customer_id
          where l.qc_id = qo.id order by l.line_no limit 1)
  from public.weighbridge_tickets t
  cross join q
  left join public.qc_outbound qo on qo.ticket_id = t.id and qo.status in ('draft', 'submitted', 'posted')
  where public.has_role('admin', 'qc_loading', 'qc_head')
    and t.direction = 'outbound'
    and t.status in ('awaiting_qc', 'qc_in_progress', 'submitted', 'posted')
    and t.weighed_at > now() - interval '45 days'
    and (q.k = ''
         or t.rst::text = q.k
         or t.vehicle_key like '%' || q.k || '%'
         or (t.status in ('awaiting_qc', 'qc_in_progress')
             and exists (select 1 from public.sales_orders so where so.status = 'open' and (upper(so.so_no) = q.k or upper(so.so_no) = 'SO-' || q.k))))
  order by (t.status in ('awaiting_qc', 'qc_in_progress')) desc, t.weighed_at desc
  limit 30;
$$;
revoke execute on function public.sales_qc_search(text) from anon;

-- ---------------------------------------------------------------------------
-- The loading details, assembled in the database so the phone, the desktop and
-- any later automatic send all read exactly the same text.
-- ---------------------------------------------------------------------------
create or replace function public.dispatch_loading_details(p_qc uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'qc_id', q.id,
    'dispatch_no', q.dispatch_no,
    'rst', t.rst,
    'vehicle_no', t.vehicle_no,
    'vehicle_type', t.vehicle_type,
    'driver_name', q.driver_name,
    'driver_phone', q.driver_phone,
    'border', q.border,
    'location', lo.name,
    'loading_weight_kg', q.loading_weight_kg,
    'ticket_net_kg', t.net_kg,
    'party', (select p.name from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
              join public.sales_orders so on so.id = sl.so_id join public.parties p on p.id = so.customer_id
              where l.qc_id = q.id order by l.line_no limit 1),
    'broker', (select b.name from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
               join public.sales_orders so on so.id = sl.so_id join public.brokers b on b.id = so.broker_id
               where l.qc_id = q.id order by l.line_no limit 1),
    'so_no', (select so.so_no from public.qc_outbound_lines l join public.so_lines sl on sl.id = l.so_line_id
              join public.sales_orders so on so.id = sl.so_id where l.qc_id = q.id order by l.line_no limit 1),
    'bags_total', coalesce((select sum(bags) from public.qc_outbound_lines where qc_id = q.id), 0),
    'lines', coalesce((select jsonb_agg(jsonb_build_object(
                          'variety', v.name, 'bags', l.bags, 'bag_weight_kg', l.bag_weight_kg, 'qty_kg', l.qty_kg,
                          'moisture_pct', l.moisture_pct, 'broken_pct', l.broken_pct,
                          'kett_value', l.kett_value, 'length_mm', l.length_mm) order by l.line_no)
                       from public.qc_outbound_lines l join public.varieties v on v.id = l.variety_id
                       where l.qc_id = q.id), '[]'))
  from public.qc_outbound q
  join public.weighbridge_tickets t on t.id = q.ticket_id
  left join public.locations lo on lo.id = q.location_id
  where q.id = p_qc;
$$;
revoke execute on function public.dispatch_loading_details(uuid) from anon;
