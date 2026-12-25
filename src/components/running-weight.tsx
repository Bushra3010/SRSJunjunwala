"use client";

import clsx from "clsx";
import { connectScale, useScale } from "@/lib/scale-connection";
import { useLiveReadings } from "@/components/live-weight";

/**
 * The running weight, always on screen in the side menu. It comes from the indicator plugged into
 * this computer, or else from the machine that pushes its readings to the ERP.
 */
export function RunningWeight({ mini }: { mini: boolean }) {
  const scale = useScale();
  const direct = scale.status === "on";
  const pushed = useLiveReadings(scale.supported !== null && !direct)[0];

  const kg = direct ? scale.kg : pushed ? Number(pushed.weight_kg) : null;
  const live = direct ? scale.live : !!pushed && !pushed.stale;
  const stable = direct ? scale.stable : pushed?.stable;
  const hint = kg === null ? (direct ? "Waiting for the machine" : "Not connected") : !live ? "No new reading" : stable ? "Stable" : stable === false ? "Settling…" : "Live";
  const figure = kg === null ? "—" : kg.toLocaleString("en-IN");

  if (mini) {
    return (
      <div className="shrink-0 border-b border-[#e8dcbc] px-1 py-3 text-center" title={`Running weight · ${hint}`}>
        <div className={clsx("text-[17px] leading-tight font-extrabold tabular-nums", live ? "text-[#14532d]" : "text-[#9a9678]")}>{figure}</div>
        <div className="text-[10px] font-semibold text-[#6b6a4f]">kg</div>
      </div>
    );
  }
  return (
    <section aria-label="Running weight" className={clsx("mx-3 mt-3 shrink-0 rounded-lg border px-3 py-3", live ? "border-[#1f6b32] bg-[#14532d] text-white" : "border-[#e3d3a8] bg-white/70 text-[#2c4a33]")}>
      <div className="flex items-center justify-between gap-2 text-[11px] font-bold">
        <span>Running weight</span>
        <span className="flex items-center gap-1.5">
          <span className={clsx("size-2 rounded-full", !live ? "bg-[#b9b49a]" : stable === false ? "bg-[#f5c451]" : "bg-[#5fdc8a]")} aria-hidden />
          {hint}
        </span>
      </div>
      <div className="mt-2 flex items-baseline gap-1.5">
        <span className={clsx("text-[48px] leading-none font-extrabold tabular-nums", !live && "opacity-60")}>{figure}</span>
        <span className="text-[15px] font-bold">kg</span>
      </div>
      {kg !== null && (
        <div className="mt-1 text-[13px] font-semibold tabular-nums opacity-80">{(kg / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} q</div>
      )}
      {scale.supported && !direct && !pushed && (
        <button type="button" className="btn-secondary mt-2 w-full justify-center py-1.5 text-xs" disabled={scale.status === "connecting"} onClick={connectScale}>
          {scale.status === "connecting" ? "Connecting…" : "Connect weighbridge"}
        </button>
      )}
      {scale.error && <p className="mt-2 text-[11px] font-medium text-red-700">{scale.error}</p>}
    </section>
  );
}
