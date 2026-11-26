-- Per-user permissions, set by the administrator in Admin → Users & roles.
--
-- * extra_roles: a user can hold more than one role. Every database check goes through
--   has_role() / current_app_roles(), so an extra role gives the same access as the main one.
--   Administrator can only be the main role.
-- * hidden_modules: modules the administrator has switched off for this user. They are
--   left out of the menu and their pages refuse to open. Administrators see everything.

alter table public.profiles add column if not exists extra_roles public.app_role[] not null default '{}';
alter table public.profiles add column if not exists hidden_modules text[] not null default '{}';

do $$ begin
  alter table public.profiles add constraint profiles_extra_roles_not_admin check (not ('admin' = any (extra_roles)));
exception when duplicate_object then null; end $$;

create or replace function public.has_role(variadic roles public.app_role[])
returns boolean
language sql stable security definer set search_path = public
as $$
  select coalesce(
    (select p.role is not null and (p.role = any (roles) or p.extra_roles && roles)
       from public.profiles p where p.id = auth.uid() and p.active),
    false
  );
$$;

-- Main role first, then the extra roles.
create or replace function public.current_app_roles()
returns public.app_role[]
language sql stable security definer set search_path = public
as $$
  select coalesce(
    (select array[p.role] || p.extra_roles from public.profiles p where p.id = auth.uid() and p.active and p.role is not null),
    '{}'::public.app_role[]
  );
$$;
revoke execute on function public.current_app_roles() from public, anon;
grant execute on function public.current_app_roles() to authenticated;

-- Later-entry deductions (Khad etc.): any of the user's roles may fill them in.
create or replace function public.can_enter_slip_deductions()
returns boolean language sql stable security definer set search_path = public
as $$
  select public.can_edit_accounts() or exists (
    select 1 from public.purchase_deduction_types d
    where d.active and d.entered_later and d.entry_roles && public.current_app_roles());
$$;

create or replace function public.set_slip_khad(p_slip uuid, p_khad numeric, p_reason text default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  s public.purchase_slips;
  d public.purchase_deduction_types;
begin
  select * into d from public.purchase_deduction_types where code = 'khad';
  -- Same rule as any deduction entered later: the accountant / admin always,
  -- plus whichever roles the khad type names (management, weighbridge operator).
  if not (public.can_edit_accounts() or coalesce(d.entered_later and d.entry_roles && public.current_app_roles(), false)) then
    raise exception 'PERMISSION_DENIED: your role cannot enter the khad reading' using errcode = '42501';
  end if;
  if p_khad is null then raise exception 'Enter the khad reading (0 if there is none).'; end if;
  if p_khad < 0 or p_khad > 100 then raise exception 'Khad must be between 0 and 100%%.'; end if;
  select * into s from public.purchase_slips where id = p_slip for update;
  if not found then raise exception 'Slip not found'; end if;
  if s.status = 'cancelled' then raise exception '% is cancelled.', s.slip_no; end if;
  if s.status = 'paid' then raise exception '% is paid. Cancel its payment first.', s.slip_no; end if;
  if s.status <> 'draft' and not public.can_edit_accounts() then
    raise exception '% is already %. Ask the accountant to change it.', s.slip_no, s.status;
  end if;
  if s.status <> 'draft' and nullif(btrim(p_reason), '') is null then
    raise exception 'Give a reason for changing the khad on % (it is already %).', s.slip_no, s.status;
  end if;

  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', coalesce(nullif(btrim(p_reason), ''), 'Khad entered'), true);
  update public.purchase_slips
  set khad_pct = p_khad,
      revision = case when status = 'draft' then revision else revision + 1 end
  where id = p_slip
  returning * into s;

  update public.purchase_slip_lines
  set rate = public.slip_khad_pct(s.khad_pct, s.params),
      pending = false,
      entered_by = auth.uid(),
      entered_at = now()
  where slip_id = p_slip and basis = 'khad';

  perform public.slip_recalc(p_slip);
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

create or replace function public.enter_slip_deduction(p_line uuid, p_rate numeric, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  l public.purchase_slip_lines;
  s public.purchase_slips;
  d public.purchase_deduction_types;
begin
  select * into l from public.purchase_slip_lines where id = p_line;
  if not found then raise exception 'Deduction line not found'; end if;
  if l.basis = 'khad' then
    raise exception 'Enter the khad reading on the slip, not a rate on this khad line.';
  end if;
  select * into s from public.purchase_slips where id = l.slip_id for update;
  select * into d from public.purchase_deduction_types where code = l.code;
  if not (public.can_edit_accounts() or coalesce(d.entered_later and d.entry_roles && public.current_app_roles(), false)) then
    raise exception 'PERMISSION_DENIED: your role cannot enter %', l.label using errcode = '42501';
  end if;
  if s.status = 'cancelled' then raise exception '% is cancelled.', s.slip_no; end if;
  if s.status = 'paid' then raise exception '% is paid. Cancel its payment first.', s.slip_no; end if;
  if s.status <> 'draft' and not public.can_edit_accounts() then
    raise exception '% is already %. Ask the accountant to change it.', s.slip_no, s.status;
  end if;
  if p_rate is null or p_rate < 0 then raise exception 'Enter the % value (0 if none).', l.label; end if;
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', l.label || ' entered', true);
  update public.purchase_slip_lines
  set rate = p_rate, pending = false, note = coalesce(nullif(btrim(p_note), ''), note), entered_by = auth.uid(), entered_at = now()
  where id = p_line;
  if s.status <> 'draft' then
    update public.purchase_slips set revision = revision + 1 where id = s.id;
  end if;
  perform public.slip_recalc(s.id);
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- Users list for Admin → Users & roles, now with the extra roles and hidden modules.
drop function if exists public.admin_list_users();
create function public.admin_list_users()
returns table (
  id uuid,
  email text,
  full_name text,
  role public.app_role,
  extra_roles public.app_role[],
  hidden_modules text[],
  plant_id uuid,
  active boolean,
  created_at timestamptz,
  last_sign_in_at timestamptz,
  banned_until timestamptz
)
language plpgsql stable security definer set search_path = public
as $$
begin
  perform public.require_role('admin', 'management');
  return query
  select p.id, coalesce(p.email, u.email::text), p.full_name, p.role, p.extra_roles, p.hidden_modules, p.plant_id, p.active, p.created_at,
         u.last_sign_in_at, u.banned_until
  from public.profiles p
  left join auth.users u on u.id = p.id
  order by p.active desc, p.created_at;
end;
$$;
revoke execute on function public.admin_list_users() from public, anon;
grant execute on function public.admin_list_users() to authenticated;

-- Audited admin events now include permission changes.
create or replace function public.record_user_event(p_user uuid, p_action text, p_reason text)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  perform public.require_role('admin');
  if p_action not in ('password_reset', 'access_blocked', 'access_restored', 'user_created', 'permissions_changed') then
    raise exception 'Unknown user event %', p_action;
  end if;
  insert into public.audit_log (table_name, record_id, pid, action, reason)
  values ('auth.users', p_user, (select email from public.profiles where id = p_user), p_action, nullif(btrim(p_reason), ''));
end;
$$;
