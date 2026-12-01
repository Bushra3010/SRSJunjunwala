-- Voice notes on purchase QC (client, 1 Dec 2026).
--
-- The purchase QC man can leave a short voice note on a truck when he is unsure what to do
-- with a deduction (e.g. a claim). The accountant listens to it on the purchase slip.
-- The audio sits in the private storage bucket "qc-voice"; the server uploads and serves it
-- (signed links) after checking the person's role. This table holds one row per note.

create table if not exists public.qc_voice_notes (
  id uuid primary key default gen_random_uuid(),
  qc_id uuid not null references public.qc_inbound (id) on delete cascade,
  storage_path text not null unique,
  mime_type text not null,
  size_bytes integer not null check (size_bytes > 0 and size_bytes <= 5242880),
  duration_s numeric(6, 1) check (duration_s is null or duration_s >= 0),
  created_by uuid not null default auth.uid() references public.profiles (id),
  by_name text,
  created_at timestamptz not null default now()
);
create index if not exists qc_voice_notes_qc_idx on public.qc_voice_notes (qc_id, created_at);

alter table public.qc_voice_notes enable row level security;

-- Who records: the purchase QC man, the QC head, the admin.
create or replace function public.can_record_qc_voice()
returns boolean language sql stable security definer set search_path = public
as $$ select public.has_role('admin', 'qc_unloading', 'qc_head'); $$;

-- Who listens: QC staff and everyone who can open purchase slips.
create or replace function public.can_hear_qc_voice()
returns boolean language sql stable security definer set search_path = public
as $$ select public.can_record_qc_voice() or public.has_role('management') or public.can_view_slips(); $$;

revoke execute on function public.can_record_qc_voice() from public, anon;
revoke execute on function public.can_hear_qc_voice() from public, anon;
grant execute on function public.can_record_qc_voice() to authenticated;
grant execute on function public.can_hear_qc_voice() to authenticated;

drop policy if exists qc_voice_read on public.qc_voice_notes;
create policy qc_voice_read on public.qc_voice_notes for select to authenticated using (public.can_hear_qc_voice());
drop policy if exists qc_voice_insert on public.qc_voice_notes;
create policy qc_voice_insert on public.qc_voice_notes for insert to authenticated
  with check (public.can_record_qc_voice() and created_by = auth.uid());
-- A person may remove their own note; the admin may remove any.
drop policy if exists qc_voice_delete on public.qc_voice_notes;
create policy qc_voice_delete on public.qc_voice_notes for delete to authenticated
  using (created_by = auth.uid() or public.has_role('admin'));

-- The private bucket (only on Supabase; the local test database has no storage schema).
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    execute $q$
      insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      values ('qc-voice', 'qc-voice', false, 5242880,
              array['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/aac', 'audio/wav', 'audio/x-m4a'])
      on conflict (id) do nothing
    $q$;
  end if;
end;
$$;
