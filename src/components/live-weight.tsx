"use client";

import { useEffect, useState } from "react";
import { createBrowserClient } from "@supabase/ssr";

type Reading = { device_id: string; weight_kg: number; stable: boolean | null; read_at: string; received_at: string; weighbridge_devices: { name: string } | null };

/** Readings pushed by the machines in the last 10 minutes. Asks rarely while no machine is sending or the tab is hidden. */
export function useLiveReadings(enabled = true) {
  const [rows, setRows] = useState<Reading[]>([]);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    if (!enabled || !url || !key) return;
    const supabase = createBrowserClient(url, key);
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      let sending = false;
      if (!document.hidden) {
        const { data } = await supabase.from("weighbridge_live").select("*, weighbridge_devices(name)").order("received_at", { ascending: false });
        if (stop) return;
        const list = (data ?? []) as Reading[];
        sending = list.some((r) => isRecent(r, Date.now()));
        setRows(list);
        setNow(Date.now());
      }
      timer = setTimeout(load, sending || document.hidden ? 1500 : 10_000);
    };
    load();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [enabled]);

  return enabled ? rows.filter((r) => isRecent(r, now)).map((r) => ({ ...r, stale: now - new Date(r.received_at).getTime() > 15_000 })) : [];
}

const isRecent = (r: Reading, now: number) => now - new Date(r.received_at).getTime() < 10 * 60_000;
