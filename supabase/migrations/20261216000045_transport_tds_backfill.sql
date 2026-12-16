-- Trips whose freight was entered before 16 Dec had no TDS % stored, so they showed TDS 0%.
-- They get the current setting (1%) like every new trip.
update public.transport_trips
   set tds_pct = public.calc_setting('freight_tds_pct', 1)
 where freight_amount is not null and tds_pct is null;
