"use client";

import { useEffect, useState } from "react";
import { createBrowserClient } from "@supabase/ssr";
import { Radio } from "lucide-react";

type Reading = { device_id: string; weight_kg: number; stable: boolean | null; read_at: string; received_at: string; weighbridge_devices: { name: string } | null };

/** Live scale reading pushed by the weighbridge machine (POST /api/weighbridge/v1/live). Hidden when no machine sends one. */
export function LiveWeight() {
  const [rows, setRows] = useState<Reading[]>([]);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    if (!url || !key) return;
    const supabase = createBrowserClient(url, key);
    let stop = false;
    const load = async () => {
      const { data } = await supabase.from("weighbridge_live").select("*, weighbridge_devices(name)").order("received_at", { ascending: false });
      if (!stop) {
        setRows((data ?? []) as Reading[]);
        setNow(Date.now());
      }
    };
    load();
    const t = setInterval(load, 1500);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, []);

  // Only machines heard from in the last 10 minutes.
  const recent = rows.filter((r) => now - new Date(r.received_at).getTime() < 10 * 60_000);
  if (!recent.length) return null;
  const use = (id: string, kg: number) => window.dispatchEvent(new CustomEvent("wb-use-weight", { detail: { id, kg } }));

  return (
    <div className="space-y-2 sm:col-span-2">
      {recent.map((r) => {
        const stale = now - new Date(r.received_at).getTime() > 15_000;
        const kg = Number(r.weight_kg);
        return (
          <div key={r.device_id} className={`flex flex-wrap items-center gap-3 rounded-lg border p-3 ${stale ? "border-line bg-canvas" : "border-[#bfe3cb] bg-[#f1faf4]"}`}>
            <Radio className={`size-5 ${stale ? "text-muted" : "text-[#14632f]"}`} />
            <div className="min-w-0">
              <p className="text-[12px] font-semibold text-muted">
                Live weight · {r.weighbridge_devices?.name ?? "Weighbridge"}
                {stale ? " · no new reading" : r.stable === false ? " · settling…" : r.stable ? " · stable" : ""}
              </p>
              <p className="text-[22px] font-extrabold tabular-nums text-ink">
                {(kg / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} q
                <span className="ml-2 text-[13px] font-semibold text-muted">{kg.toLocaleString("en-IN")} kg</span>
              </p>
            </div>
            <div className="ml-auto flex gap-2">
              <button type="button" className="btn-secondary" disabled={stale || r.stable === false} onClick={() => use("gross_kg", kg)}>
                Use as gross
              </button>
              <button type="button" className="btn-secondary" disabled={stale || r.stable === false} onClick={() => use("tare_kg", kg)}>
                Use as tare
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
