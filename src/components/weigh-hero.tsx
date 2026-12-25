"use client";

import { useEffect, useRef, useState } from "react";
import { CircleCheck, Settings2 } from "lucide-react";
import { useLiveReadings } from "@/components/live-weight";
import { ScaleSettingsPanel } from "@/components/scale-reader";
import { connectScale, disconnectScale, useScale } from "@/lib/scale-connection";

type Target = { id: string; label: string; key: "F1" | "F2" };

/** The weight on the weighbridge right now, across the top of the weighing screen, with F1 / F2 to take it. */
export function WeighHero({ targets }: { targets: Target[] }) {
  const scale = useScale();
  const [showSettings, setShowSettings] = useState(false);
  const direct = scale.status === "on";
  const pushed = useLiveReadings(scale.supported !== null && !direct)[0];
  const kg = direct ? scale.kg : pushed ? Number(pushed.weight_kg) : null;
  const live = direct ? scale.live : !!pushed && !pushed.stale;
  const stable = direct ? scale.stable : pushed?.stable !== false;
  const canUse = live && stable && kg !== null && kg > 0;

  const latest = useRef({ targets, kg, canUse });
  useEffect(() => {
    latest.current = { targets, kg, canUse };
  });
  const take = (id: string) => {
    const { kg, canUse } = latest.current;
    if (canUse) window.dispatchEvent(new CustomEvent("wb-use-weight", { detail: { id, kg } }));
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = latest.current.targets.find((x) => x.key === e.key);
      if (!t) return;
      e.preventDefault();
      take(t.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const state = kg === null ? (direct ? "Waiting for the machine" : "Not connected") : !live ? "No new reading" : stable ? "Stable" : "Settling…";
  return (
    <section aria-label="Current weight" className="mb-5">
      <div className="flex flex-wrap items-center gap-x-8 gap-y-4 rounded-xl bg-[#14532d] px-6 py-5 text-white">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold text-white/80">{direct || !pushed ? "Current weight" : `Current weight · ${pushed.weighbridge_devices?.name ?? "Weighbridge"}`}</p>
          <p className={`mt-1 flex flex-wrap items-baseline gap-x-3 leading-none font-extrabold tabular-nums ${live ? "" : "opacity-60"}`}>
            <span className="text-[clamp(64px,10vw,128px)]">{kg === null ? "—" : kg.toLocaleString("en-IN")}</span>
            <span className="text-[clamp(24px,3vw,40px)]">kg</span>
            {kg !== null && (
              <span className="text-[18px] font-semibold text-white/80">{(kg / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} q</span>
            )}
          </p>
        </div>
        <div className="flex flex-col items-stretch gap-2">
          <span
            className={`flex items-center justify-center gap-2 rounded-lg px-4 py-2 text-[16px] font-bold ${live && stable ? "bg-[#1f9d4d]" : live ? "bg-[#f5c451] text-[#3b2a00]" : "bg-white/15"}`}
          >
            {live && stable && <CircleCheck className="size-5" />}
            {state}
          </span>
          <div className="flex gap-2">
            {targets.map((t) => (
              <button key={t.id} type="button" className="btn-secondary" disabled={!canUse} onClick={() => take(t.id)}>
                Take {t.label} ({t.key})
              </button>
            ))}
          </div>
          {scale.supported && (
            <div className="flex gap-2">
              <button type="button" className="btn-secondary flex-1 justify-center" disabled={scale.status === "connecting"} onClick={direct ? disconnectScale : connectScale}>
                {direct ? "Disconnect" : scale.status === "connecting" ? "Connecting…" : "Connect weighbridge"}
              </button>
              <button type="button" className="btn-secondary" aria-label="Port settings" aria-expanded={showSettings} onClick={() => setShowSettings((v) => !v)}>
                <Settings2 className="size-4" />
              </button>
            </div>
          )}
        </div>
      </div>
      {scale.error && <p className="mt-2 text-[13px] font-medium text-red-700">{scale.error}</p>}
      {scale.supported === false && !pushed && (
        <p className="mt-2 text-[13px] text-slate-500">To read the weight straight from the weighbridge, open the ERP in Chrome or Edge on the weighbridge computer.</p>
      )}
      {showSettings && <div className="mt-3"><ScaleSettingsPanel /></div>}
    </section>
  );
}
