-- Labour (daily wages), client 29 Nov 2026: a Labour supervisor role who records the day's work.
-- Kept in its own migration: a new enum value cannot be used in the transaction that adds it.
alter type public.app_role add value if not exists 'labour_supervisor';
