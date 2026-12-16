-- Apply to live: 2026-12-17. Migration 20261217000046 (sales order broker in admin edit).
begin;
-- Client 17 Dec: a sales order has a broker (the column existed; the form did not show it).
-- The admin edit now saves the broker too. Sent but empty = no broker; not sent = unchanged.
create or replace function public.edit_sales_order(p_id uuid, p jsonb, p_lines jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  so public.sales_orders;
  l jsonb;
  v_line public.so_lines;
  v_done numeric;
  v_keep uuid[] := '{}';
  v_no integer := 0;
  v_id uuid;
begin
  perform public.require_role('admin');
  select * into so from public.sales_orders where id = p_id for update;
  if not found then raise exception 'Sales order not found'; end if;
  if jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'Keep at least one line on the order';
  end if;

  begin
    update public.sales_orders set
      customer_id = coalesce(nullif(p ->> 'customer_id', '')::uuid, customer_id),
      broker_id = case when p ? 'broker_id' then nullif(p ->> 'broker_id', '')::uuid else broker_id end,
      order_date = coalesce(nullif(p ->> 'order_date', '')::date, order_date),
      required_by = nullif(p ->> 'required_by', '')::date,
      notes = nullif(btrim(p ->> 'notes'), ''),
      for_place = nullif(btrim(p ->> 'for_place'), ''),
      billing_name = nullif(btrim(p ->> 'billing_name'), ''),
      packing_kg = nullif(p ->> 'packing_kg', '')::numeric,
      cd_pct = nullif(p ->> 'cd_pct', '')::numeric,
      cd_days = nullif(p ->> 'cd_days', '')::integer,
      brokerage_pct = nullif(p ->> 'brokerage_pct', '')::numeric,
      moisture_max_pct = nullif(p ->> 'moisture_max_pct', '')::numeric,
      daane_g = nullif(p ->> 'daane_g', '')::numeric,
      kett = nullif(p ->> 'kett', '')::numeric,
      grain_length_mm = nullif(p ->> 'grain_length_mm', '')::numeric,
      loading_from = nullif(p ->> 'loading_from', '')::date
    where id = p_id;
  exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow then
    raise exception 'Check the numbers and dates in the order details.';
  end;

  -- Lines kept (by id), checked against what is already dispatched.
  for l in select * from jsonb_array_elements(p_lines) loop
    v_id := nullif(l ->> 'id', '')::uuid;
    if v_id is not null then v_keep := v_keep || v_id; end if;
  end loop;
  for v_line in select * from public.so_lines where so_id = p_id and not (id = any(v_keep)) loop
    select coalesce(sum(dispatched_kg), 0) into v_done from public.so_line_balances where so_line_id = v_line.id;
    if v_done > 0 or exists (select 1 from public.qc_outbound_lines where so_line_id = v_line.id)
       or exists (select 1 from public.weighbridge_tickets where so_line_id = v_line.id) then
      raise exception 'Line % has trucks against it and cannot be removed', v_line.line_no;
    end if;
    delete from public.so_lines where id = v_line.id;
  end loop;

  -- Renumber after the highest kept line so new numbers never clash.
  select coalesce(max(line_no), 0) into v_no from public.so_lines where so_id = p_id;
  for l in select * from jsonb_array_elements(p_lines) loop
    v_id := nullif(l ->> 'id', '')::uuid;
    if coalesce((l ->> 'ordered_kg')::numeric, 0) <= 0 then raise exception 'Every line needs a quantity more than 0'; end if;
    if v_id is null then
      v_no := v_no + 1;
      insert into public.so_lines (so_id, line_no, variety_id, ordered_kg, rate_per_qtl)
      values (p_id, v_no, (l ->> 'variety_id')::uuid, (l ->> 'ordered_kg')::numeric, nullif(l ->> 'rate_per_qtl', '')::numeric);
    else
      select * into v_line from public.so_lines where id = v_id and so_id = p_id;
      if not found then raise exception 'A line does not belong to this order'; end if;
      select coalesce(sum(dispatched_kg), 0) into v_done from public.so_line_balances where so_line_id = v_id;
      if v_done > 0 and (l ->> 'variety_id')::uuid <> v_line.variety_id then
        raise exception 'Line %: the variety cannot change after dispatch', v_line.line_no;
      end if;
      if (l ->> 'ordered_kg')::numeric < v_done then
        raise exception 'Line %: quantity cannot go below the % kg already dispatched', v_line.line_no, v_done;
      end if;
      update public.so_lines set variety_id = (l ->> 'variety_id')::uuid, ordered_kg = (l ->> 'ordered_kg')::numeric,
             rate_per_qtl = nullif(l ->> 'rate_per_qtl', '')::numeric
       where id = v_id;
    end if;
  end loop;
end;
$$;
revoke execute on function public.edit_sales_order(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.edit_sales_order(uuid, jsonb, jsonb) to authenticated;
commit;
