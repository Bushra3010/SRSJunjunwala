-- Party name at the weighbridge (client, 1 Dec 2026).
--
-- A broker often books a sauda as a quantity and a rate only; the party is known when the
-- truck arrives. On Assign sauda the weighbridge operator may type the party after picking
-- the PO (optional). A name already in the masters is reused (case and spaces ignored);
-- a new name is added as a supplier.

create or replace function public.weighbridge_party(p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_name text := regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g');
  v_id uuid;
begin
  perform public.require_role('weighbridge_operator', 'admin', 'management');
  if v_name = '' then return null; end if;
  if length(v_name) > 120 then raise exception 'The party name is too long.'; end if;

  select id into v_id from public.parties
   where lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = lower(v_name)
   order by active desc, created_at
   limit 1;
  if v_id is not null then
    -- A customer who now also sells to us becomes both.
    update public.parties set kind = 'both' where id = v_id and kind = 'customer';
    return v_id;
  end if;

  insert into public.parties (name, kind) values (v_name, 'supplier') returning id into v_id;
  return v_id;
end;
$$;
revoke execute on function public.weighbridge_party(text) from public, anon;
grant execute on function public.weighbridge_party(text) to authenticated;
