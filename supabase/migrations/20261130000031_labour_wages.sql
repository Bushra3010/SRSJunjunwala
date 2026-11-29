-- Labour (daily wages), client 29 Nov 2026.
--
-- Hamali is paid per bag, at a rate that depends on the work and the bag. The rate card holds
-- every kind of work with a rate that changes from a date (old work keeps the old rate).
--
-- Entries come from three places:
--   * Unloading  — a posted purchase QC: accepted bags at the 'unloading' rate and rejected /
--                  returned bags at the 'unloading_reject' rate (rejected bags are paid too).
--   * Loading    — a posted dispatch: each line's bags at the 'loading' rate for its bag weight
--                  (or for its variety, e.g. Polish).
--   * Extra work — added by the labour supervisor (stack to stack, packing, transfers ...).
-- Automatic entries arrive as 'pending'. The supervisor sets the gang (and changes the work if it
-- was e.g. packing + loading), confirms, and management approves the day. Approved days are
-- locked and count towards what each gang is owed; payments to a gang are recorded here.

-- ---------------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------------
create or replace function public.can_view_labour()
returns boolean language sql stable security definer set search_path = public
as $$ select public.has_role('admin', 'management', 'labour_supervisor', 'accountant'); $$;
create or replace function public.can_edit_labour()
returns boolean language sql stable security definer set search_path = public
as $$ select public.has_role('admin', 'management', 'labour_supervisor'); $$;
create or replace function public.can_approve_labour()
returns boolean language sql stable security definer set search_path = public
as $$ select public.has_role('admin', 'management'); $$;
create or replace function public.can_pay_labour()
returns boolean language sql stable security definer set search_path = public
as $$ select public.has_role('admin', 'management', 'accountant'); $$;

create or replace function public.labour_require(p_ok boolean, p_what text)
returns void language plpgsql stable as $$
begin
  if not coalesce(p_ok, false) then
    raise exception 'PERMISSION_DENIED: your role cannot %', p_what using errcode = '42501';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Rate card
-- ---------------------------------------------------------------------------
create table if not exists public.labour_work_types (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  category text not null default 'other'
    check (category in ('unloading', 'loading', 'packing', 'stacking', 'dhala', 'other')),
  -- Automatic entries: which work an unloading / rejected-bag / loading entry starts as.
  auto_rule text check (auto_rule in ('unloading', 'unloading_reject', 'loading')),
  -- For 'loading': the bag weights (kg) this rate is for, or a word in the variety name (e.g. polish).
  bag_kgs numeric[] not null default '{}',
  variety_match text,
  sort_order integer not null default 100,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.labour_rates (
  id uuid primary key default gen_random_uuid(),
  work_type_id uuid not null references public.labour_work_types (id) on delete cascade,
  rate numeric(10, 2) not null check (rate >= 0),
  effective_from date not null,
  set_by uuid default auth.uid(),
  set_at timestamptz not null default now(),
  unique (work_type_id, effective_from)
);

-- Rate of a work on a day: the latest rate that had started by then.
create or replace function public.labour_rate_on(p_work_type uuid, p_date date)
returns numeric language sql stable security definer set search_path = public as $$
  select rate from public.labour_rates
  where work_type_id = p_work_type and effective_from <= p_date
  order by effective_from desc limit 1;
$$;

-- ---------------------------------------------------------------------------
-- Gangs (the thekedar / mukadam is paid for the gang)
-- ---------------------------------------------------------------------------
create table if not exists public.labour_gangs (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  head_name text,
  phone text,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Work entries
-- ---------------------------------------------------------------------------
create sequence if not exists public.labour_entry_seq start 1;
create table if not exists public.labour_entries (
  id uuid primary key default gen_random_uuid(),
  entry_no text not null unique default ('LW-' || lpad(nextval('public.labour_entry_seq')::text, 5, '0')),
  plant_id uuid references public.plants (id),
  work_date date not null,
  work_type_id uuid references public.labour_work_types (id),
  gang_id uuid references public.labour_gangs (id),
  bags numeric(12, 2) not null check (bags > 0),
  rate numeric(10, 2) not null default 0,
  amount numeric(14, 2) generated always as (round(bags * rate, 2)) stored,
  source text not null check (source in ('unloading', 'unloading_reject', 'loading', 'manual')),
  source_ref uuid,
  reference text,
  from_place text,
  to_place text,
  remarks text,
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'approved', 'cancelled')),
  approved_by uuid,
  approved_at timestamptz,
  cancel_reason text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists labour_entries_one_auto on public.labour_entries (source, source_ref) where source <> 'manual';
create index if not exists labour_entries_date_idx on public.labour_entries (work_date, status);
create index if not exists labour_entries_gang_idx on public.labour_entries (gang_id, status);

create sequence if not exists public.labour_payment_seq start 1;
create table if not exists public.labour_payments (
  id uuid primary key default gen_random_uuid(),
  payment_no text not null unique default ('LP-' || lpad(nextval('public.labour_payment_seq')::text, 5, '0')),
  gang_id uuid not null references public.labour_gangs (id),
  amount numeric(14, 2) not null check (amount > 0),
  paid_on date not null,
  mode text not null check (mode in ('Cash', 'UPI', 'NEFT', 'IMPS', 'RTGS', 'Cheque', 'Other')),
  reference text,
  period_from date,
  period_to date,
  remarks text,
  status text not null default 'posted' check (status in ('posted', 'cancelled')),
  cancel_reason text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);

create trigger labour_entries_touch before update on public.labour_entries
  for each row execute function public.touch_updated_at();
create trigger audit_labour_entries after insert or update or delete on public.labour_entries
  for each row execute function public.audit_trigger();
create trigger audit_labour_rates after insert or update or delete on public.labour_rates
  for each row execute function public.audit_trigger();
create trigger audit_labour_work_types after insert or update or delete on public.labour_work_types
  for each row execute function public.audit_trigger();
create trigger audit_labour_gangs after insert or update or delete on public.labour_gangs
  for each row execute function public.audit_trigger();
create trigger audit_labour_payments after insert or update or delete on public.labour_payments
  for each row execute function public.audit_trigger();

-- Entries and payments change only through the functions below.
create or replace function public.labour_write_guard()
returns trigger language plpgsql as $$
begin
  if current_setting('app.via_rpc', true) = 'on' then return coalesce(new, old); end if;
  raise exception 'Labour entries and payments change only through the labour actions.' using errcode = '42501';
end;
$$;
create trigger labour_entries_guard before insert or update or delete on public.labour_entries
  for each row execute function public.labour_write_guard();
create trigger labour_payments_guard before insert or update or delete on public.labour_payments
  for each row execute function public.labour_write_guard();

alter table public.labour_work_types enable row level security;
alter table public.labour_rates enable row level security;
alter table public.labour_gangs enable row level security;
alter table public.labour_entries enable row level security;
alter table public.labour_payments enable row level security;
create policy labour_work_types_read on public.labour_work_types for select to authenticated using (public.can_view_labour());
create policy labour_work_types_write on public.labour_work_types for all to authenticated
  using (public.can_approve_labour()) with check (public.can_approve_labour());
create policy labour_rates_read on public.labour_rates for select to authenticated using (public.can_view_labour());
create policy labour_gangs_read on public.labour_gangs for select to authenticated using (public.can_view_labour());
create policy labour_gangs_write on public.labour_gangs for all to authenticated
  using (public.can_approve_labour() or public.has_role('labour_supervisor'))
  with check (public.can_approve_labour() or public.has_role('labour_supervisor'));
create policy labour_entries_read on public.labour_entries for select to authenticated using (public.can_view_labour());
create policy labour_payments_read on public.labour_payments for select to authenticated using (public.can_view_labour());

-- ---------------------------------------------------------------------------
-- Rate card: seed (client's list, 29 Nov 2026) and changes
-- ---------------------------------------------------------------------------
with w (name, category, auto_rule, bag_kgs, variety_match, sort_order, rate) as (values
  ('Loading – 50KG/40kg', 'loading', 'loading', '{50,40}'::numeric[], null::text, 10, 3::numeric),
  ('Packing + Loading – 50KG/40kg', 'packing', null, '{}', null, 20, 5),
  ('Mixing + Packing + Stacking – 50KG/40kg', 'packing', null, '{}', null, 30, 6),
  ('Packing + Stack – 50kg/40kg', 'packing', null, '{}', null, 40, 5),
  ('Packing + Distance Stacking – 50KG', 'packing', null, '{}', null, 50, 6),
  ('Stack to Stack – 50KG/40kg', 'stacking', null, '{}', null, 60, 3),
  ('Stack to Machine – 50KG', 'stacking', null, '{}', null, 70, 3),
  ('Loading – 25KG/30kg', 'loading', 'loading', '{25,30}', null, 80, 2),
  ('Packing + Loading/Stack – 25KG/30kg', 'packing', null, '{}', null, 90, 4),
  ('Packing + Loading – 10KG Master Bag', 'packing', 'loading', '{10}', null, 100, 16),
  ('Packing + Loading – 3 KG Master Bag', 'packing', 'loading', '{3}', null, 110, 25),
  ('Packing + Loading – 5 KG Master Bag', 'packing', 'loading', '{5}', null, 120, 21),
  ('Dhala – Bori', 'dhala', null, '{}', null, 130, 3.25),
  ('Stack – Bori', 'stacking', null, '{}', null, 140, 3),
  ('Dhala – Bora', 'dhala', null, '{}', null, 150, 4.25),
  ('Stack – Bora', 'stacking', null, '{}', null, 160, 4),
  ('Dhala Distance – Bori', 'dhala', null, '{}', null, 170, 4.35),
  ('Loading – POLISH', 'loading', 'loading', '{}', 'polish', 180, 3.5),
  ('Packing + Dhala – Bori', 'packing', null, '{}', null, 190, 6),
  ('Packing + Dhala – Bora', 'packing', null, '{}', null, 200, 8),
  ('Packing + Dhala – Bori Door Se', 'packing', null, '{}', null, 210, 7.35),
  ('Packing + Dhala – Bori Paas Se', 'packing', null, '{}', null, 220, 6.25),
  ('Loading + Unloading – Bori Stack', 'unloading', 'unloading', '{}', null, 230, 6.25),
  ('Loading + Unloading – Return/Reject Bori', 'unloading', 'unloading_reject', '{}', null, 240, 6),
  ('Dala', 'other', null, '{}', null, 250, 1),
  ('Loading/Unloading Godown', 'other', null, '{}', null, 260, 4)
), ins as (
  insert into public.labour_work_types (name, category, auto_rule, bag_kgs, variety_match, sort_order)
  select name, category, auto_rule, bag_kgs, variety_match, sort_order from w
  on conflict (name) do nothing
  returning id, name
)
insert into public.labour_rates (work_type_id, rate, effective_from)
select ins.id, w.rate, date '2026-11-01' from ins join w using (name);

-- A new rate from a date. Work not yet approved from that date on moves to it.
create or replace function public.labour_set_rate(p_work_type uuid, p_rate numeric, p_from date)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.labour_require(public.can_approve_labour(), 'change labour rates');
  if p_rate is null or p_rate < 0 then raise exception 'Enter the rate (0 or more).'; end if;
  if p_from is null then raise exception 'Enter the date the rate starts from.'; end if;
  insert into public.labour_rates (work_type_id, rate, effective_from) values (p_work_type, round(p_rate, 2), p_from)
  on conflict (work_type_id, effective_from) do update set rate = excluded.rate, set_by = auth.uid(), set_at = now();
  perform set_config('app.via_rpc', 'on', true);
  update public.labour_entries e set rate = coalesce(public.labour_rate_on(e.work_type_id, e.work_date), 0)
  where e.work_type_id = p_work_type and e.work_date >= p_from and e.status in ('pending', 'confirmed');
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Automatic entries from QC (idempotent; safe to call as often as you like)
-- ---------------------------------------------------------------------------
create or replace function public.labour_pull(p_from date, p_to date)
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_unload uuid := (select id from public.labour_work_types where auto_rule = 'unloading' and active order by sort_order limit 1);
  v_reject uuid := (select id from public.labour_work_types where auto_rule = 'unloading_reject' and active order by sort_order limit 1);
  v_new integer := 0;
  v_n integer;
  r record;
  v_type uuid;
begin
  perform public.labour_require(public.can_edit_labour() or public.can_view_labour(), 'see labour entries');
  perform set_config('app.via_rpc', 'on', true);

  -- Unloading: posted purchase QC. Accepted bags, and rejected / returned bags separately.
  for r in
    select q.id, q.plant_id, ((coalesce(q.submitted_at, q.posted_at)) at time zone 'Asia/Kolkata')::date as d,
           'RST ' || t.rst || ' · ' || t.vehicle_no as ref,
           sum(l.sacks_received - l.rejected_bags - l.returned_sacks) as ok_bags,
           sum(l.rejected_bags + l.returned_sacks) as bad_bags
    from public.qc_inbound q
    join public.weighbridge_tickets t on t.id = q.ticket_id
    join public.qc_inbound_lines l on l.qc_id = q.id
    where q.status = 'posted'
      and ((coalesce(q.submitted_at, q.posted_at)) at time zone 'Asia/Kolkata')::date between p_from and p_to
    group by q.id, q.plant_id, t.rst, t.vehicle_no
  loop
    if r.ok_bags > 0 then
      insert into public.labour_entries (plant_id, work_date, work_type_id, bags, rate, source, source_ref, reference)
      values (r.plant_id, r.d, v_unload, r.ok_bags, coalesce(public.labour_rate_on(v_unload, r.d), 0), 'unloading', r.id, r.ref)
      on conflict (source, source_ref) where source <> 'manual' do nothing;
      get diagnostics v_n = row_count; v_new := v_new + v_n;
    end if;
    if r.bad_bags > 0 then
      insert into public.labour_entries (plant_id, work_date, work_type_id, bags, rate, source, source_ref, reference, remarks)
      values (r.plant_id, r.d, v_reject, r.bad_bags, coalesce(public.labour_rate_on(v_reject, r.d), 0), 'unloading_reject', r.id, r.ref,
              'Rejected / returned bags')
      on conflict (source, source_ref) where source <> 'manual' do nothing;
      get diagnostics v_n = row_count; v_new := v_new + v_n;
    end if;
  end loop;

  -- Loading: each line of a posted dispatch, at the loading rate for its variety or bag weight.
  for r in
    select l.id, q.plant_id, (q.posted_at at time zone 'Asia/Kolkata')::date as d, l.bags, l.bag_weight_kg, v.name as variety,
           coalesce(q.dispatch_no, 'Dispatch') || ' · ' || t.vehicle_no || ' · ' || v.name || ' ' || l.bag_weight_kg::numeric(8, 0) || ' kg' as ref
    from public.qc_outbound q
    join public.weighbridge_tickets t on t.id = q.ticket_id
    join public.qc_outbound_lines l on l.qc_id = q.id
    join public.varieties v on v.id = l.variety_id
    where q.status = 'posted' and (q.posted_at at time zone 'Asia/Kolkata')::date between p_from and p_to
  loop
    select id into v_type from public.labour_work_types w
    where w.active and w.auto_rule = 'loading'
      and ((w.variety_match is not null and r.variety ilike '%' || w.variety_match || '%')
           or (w.variety_match is null and r.bag_weight_kg = any (w.bag_kgs)))
    order by (w.variety_match is null), w.sort_order limit 1;
    insert into public.labour_entries (plant_id, work_date, work_type_id, bags, rate, source, source_ref, reference, remarks)
    values (r.plant_id, r.d, v_type, r.bags, coalesce(public.labour_rate_on(v_type, r.d), 0), 'loading', r.id, r.ref,
            case when v_type is null then 'No loading rate for this bag — choose the work' end)
    on conflict (source, source_ref) where source <> 'manual' do nothing;
    get diagnostics v_n = row_count; v_new := v_new + v_n;
  end loop;

  -- A QC reversed or cancelled after the pull takes its open entries with it.
  update public.labour_entries e set status = 'cancelled', cancel_reason = 'QC reversed / cancelled'
  where e.status in ('pending', 'confirmed') and e.source in ('unloading', 'unloading_reject')
    and exists (select 1 from public.qc_inbound q where q.id = e.source_ref and q.status in ('reversed', 'cancelled'));
  update public.labour_entries e set status = 'cancelled', cancel_reason = 'Dispatch reversed / cancelled'
  where e.status in ('pending', 'confirmed') and e.source = 'loading'
    and exists (select 1 from public.qc_outbound_lines l join public.qc_outbound q on q.id = l.qc_id
                where l.id = e.source_ref and q.status in ('reversed', 'cancelled'));

  perform set_config('app.via_rpc', 'off', true);
  return v_new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Entering, confirming and approving work
-- ---------------------------------------------------------------------------
-- p: {work_date, work_type_id, gang_id, bags, from_place, to_place, remarks}. No id = extra work.
create or replace function public.labour_save_entry(p_id uuid, p jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  e public.labour_entries;
  v_date date;
  v_type uuid;
  v_bags numeric;
begin
  perform public.labour_require(public.can_edit_labour(), 'enter labour work');
  begin
    v_date := nullif(p ->> 'work_date', '')::date;
    v_type := nullif(p ->> 'work_type_id', '')::uuid;
    v_bags := nullif(p ->> 'bags', '')::numeric;
  exception when others then raise exception 'Check the date, the work and the number of bags.';
  end;
  if p_id is not null then
    select * into e from public.labour_entries where id = p_id for update;
    if not found then raise exception 'Entry not found'; end if;
    if e.status in ('approved', 'cancelled') then raise exception '% is %; it cannot be changed.', e.entry_no, e.status; end if;
  end if;
  v_date := coalesce(v_date, e.work_date);
  v_type := case when p ? 'work_type_id' then v_type else e.work_type_id end;
  v_bags := coalesce(v_bags, e.bags);
  if v_date is null then raise exception 'Enter the date of the work.'; end if;
  if v_date > (now() at time zone 'Asia/Kolkata')::date then raise exception 'The work date cannot be in the future.'; end if;
  if v_type is null then raise exception 'Choose the work.'; end if;
  if v_bags is null or v_bags <= 0 then raise exception 'Enter the number of bags.'; end if;
  if e.id is not null and e.source <> 'manual' and v_date <> e.work_date then
    raise exception 'The date of an unloading / loading entry comes from QC.';
  end if;

  perform set_config('app.via_rpc', 'on', true);
  if e.id is null then
    insert into public.labour_entries (plant_id, work_date, work_type_id, gang_id, bags, rate, source, from_place, to_place, remarks, status)
    values ((select plant_id from public.profiles where id = auth.uid()), v_date, v_type, nullif(p ->> 'gang_id', '')::uuid, v_bags,
            coalesce(public.labour_rate_on(v_type, v_date), 0), 'manual',
            nullif(btrim(p ->> 'from_place'), ''), nullif(btrim(p ->> 'to_place'), ''), nullif(btrim(p ->> 'remarks'), ''), 'pending')
    returning * into e;
  else
    update public.labour_entries set
      work_date = v_date, work_type_id = v_type, bags = v_bags,
      rate = coalesce(public.labour_rate_on(v_type, v_date), 0),
      gang_id = case when p ? 'gang_id' then nullif(p ->> 'gang_id', '')::uuid else gang_id end,
      from_place = case when p ? 'from_place' then nullif(btrim(p ->> 'from_place'), '') else from_place end,
      to_place = case when p ? 'to_place' then nullif(btrim(p ->> 'to_place'), '') else to_place end,
      remarks = case when p ? 'remarks' then nullif(btrim(p ->> 'remarks'), '') else remarks end,
      -- A change sends a confirmed entry back for confirming.
      status = 'pending'
    where id = e.id returning * into e;
  end if;
  perform set_config('app.via_rpc', 'off', true);
  return e.id;
end;
$$;

create or replace function public.labour_confirm(p_ids uuid[])
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_missing text;
  v_n integer;
begin
  perform public.labour_require(public.can_edit_labour(), 'confirm labour work');
  select string_agg(entry_no, ', ') into v_missing from public.labour_entries
  where id = any (p_ids) and status = 'pending' and (gang_id is null or work_type_id is null);
  if v_missing is not null then raise exception 'Choose the gang and the work first: %', v_missing; end if;
  perform set_config('app.via_rpc', 'on', true);
  update public.labour_entries set status = 'confirmed' where id = any (p_ids) and status = 'pending';
  get diagnostics v_n = row_count;
  perform set_config('app.via_rpc', 'off', true);
  return v_n;
end;
$$;

-- Approve a day: every confirmed entry of the day is locked and counts towards the gangs' wages.
create or replace function public.labour_approve_day(p_date date)
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_n integer;
begin
  perform public.labour_require(public.can_approve_labour(), 'approve labour work');
  perform set_config('app.via_rpc', 'on', true);
  update public.labour_entries set status = 'approved', approved_by = auth.uid(), approved_at = now()
  where work_date = p_date and status = 'confirmed';
  get diagnostics v_n = row_count;
  perform set_config('app.via_rpc', 'off', true);
  if v_n = 0 then raise exception 'Nothing confirmed on % to approve.', to_char(p_date, 'DD Mon YYYY'); end if;
  return v_n;
end;
$$;

create or replace function public.labour_cancel_entry(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare
  e public.labour_entries;
begin
  select * into e from public.labour_entries where id = p_id for update;
  if not found then raise exception 'Entry not found'; end if;
  if e.status = 'approved' then
    perform public.labour_require(public.can_approve_labour(), 'cancel approved labour work');
  else
    perform public.labour_require(public.can_edit_labour(), 'cancel labour work');
  end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'Give a reason.'; end if;
  if e.status = 'cancelled' then raise exception '% is already cancelled.', e.entry_no; end if;
  perform set_config('app.via_rpc', 'on', true);
  perform set_config('app.reason', btrim(p_reason), true);
  update public.labour_entries set status = 'cancelled', cancel_reason = btrim(p_reason) where id = p_id;
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Payments to gangs
-- ---------------------------------------------------------------------------
create or replace function public.labour_record_payment(p_gang uuid, p_amount numeric, p_paid_on date, p_mode text,
  p_reference text default null, p_from date default null, p_to date default null, p_remarks text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  perform public.labour_require(public.can_pay_labour(), 'pay labour');
  if coalesce(p_amount, 0) <= 0 then raise exception 'Amount must be more than zero.'; end if;
  if p_paid_on is null or p_paid_on > (now() at time zone 'Asia/Kolkata')::date then raise exception 'Payment date cannot be in the future.'; end if;
  if p_mode not in ('Cash', 'UPI', 'NEFT', 'IMPS', 'RTGS', 'Cheque', 'Other') then raise exception 'Choose how it was paid.'; end if;
  perform set_config('app.via_rpc', 'on', true);
  insert into public.labour_payments (gang_id, amount, paid_on, mode, reference, period_from, period_to, remarks)
  values (p_gang, round(p_amount, 2), p_paid_on, p_mode, nullif(btrim(p_reference), ''), p_from, p_to, nullif(btrim(p_remarks), ''))
  returning id into v_id;
  perform set_config('app.via_rpc', 'off', true);
  return v_id;
end;
$$;

create or replace function public.labour_cancel_payment(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.labour_require(public.can_pay_labour(), 'cancel labour payments');
  if nullif(btrim(p_reason), '') is null then raise exception 'Give a reason.'; end if;
  perform set_config('app.via_rpc', 'on', true);
  update public.labour_payments set status = 'cancelled', cancel_reason = btrim(p_reason) where id = p_id and status = 'posted';
  if not found then raise exception 'Payment not found or already cancelled.'; end if;
  perform set_config('app.via_rpc', 'off', true);
end;
$$;

-- What each gang has earned (approved work), been paid, and is owed.
create or replace function public.labour_gang_balances(p_from date default null, p_to date default null)
returns table (gang_id uuid, gang text, head_name text, bags numeric, earned numeric, paid numeric, balance numeric, pending_amount numeric)
language sql stable security definer set search_path = public as $$
  select g.id, g.name, g.head_name,
         coalesce((select sum(e.bags) from public.labour_entries e where e.gang_id = g.id and e.status = 'approved'
                   and (p_from is null or e.work_date >= p_from) and (p_to is null or e.work_date <= p_to)), 0),
         coalesce((select sum(e.amount) from public.labour_entries e where e.gang_id = g.id and e.status = 'approved'
                   and (p_from is null or e.work_date >= p_from) and (p_to is null or e.work_date <= p_to)), 0),
         coalesce((select sum(p.amount) from public.labour_payments p where p.gang_id = g.id and p.status = 'posted'
                   and (p_from is null or p.paid_on >= p_from) and (p_to is null or p.paid_on <= p_to)), 0),
         coalesce((select sum(e.amount) from public.labour_entries e where e.gang_id = g.id and e.status = 'approved'), 0)
           - coalesce((select sum(p.amount) from public.labour_payments p where p.gang_id = g.id and p.status = 'posted'), 0),
         coalesce((select sum(e.amount) from public.labour_entries e where e.gang_id = g.id and e.status in ('pending', 'confirmed')), 0)
  from public.labour_gangs g
  where public.can_view_labour()
  order by g.name;
$$;

revoke execute on function public.labour_set_rate(uuid, numeric, date) from public, anon;
revoke execute on function public.labour_pull(date, date) from public, anon;
revoke execute on function public.labour_save_entry(uuid, jsonb) from public, anon;
revoke execute on function public.labour_confirm(uuid[]) from public, anon;
revoke execute on function public.labour_approve_day(date) from public, anon;
revoke execute on function public.labour_cancel_entry(uuid, text) from public, anon;
revoke execute on function public.labour_record_payment(uuid, numeric, date, text, text, date, date, text) from public, anon;
revoke execute on function public.labour_cancel_payment(uuid, text) from public, anon;
revoke execute on function public.labour_gang_balances(date, date) from public, anon;
grant execute on function public.labour_set_rate(uuid, numeric, date) to authenticated;
grant execute on function public.labour_pull(date, date) to authenticated;
grant execute on function public.labour_save_entry(uuid, jsonb) to authenticated;
grant execute on function public.labour_confirm(uuid[]) to authenticated;
grant execute on function public.labour_approve_day(date) to authenticated;
grant execute on function public.labour_cancel_entry(uuid, text) to authenticated;
grant execute on function public.labour_record_payment(uuid, numeric, date, text, text, date, date, text) to authenticated;
grant execute on function public.labour_cancel_payment(uuid, text) to authenticated;
grant execute on function public.labour_gang_balances(date, date) to authenticated;
