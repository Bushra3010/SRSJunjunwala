"use client";

import { useEffect, useState } from "react";
import { WEIGHT_CHANGED_EVENT } from "@/components/weight-input";

/** Net weight of the ticket being filled in: gross less tare, once both are there. */
export function NetPreview({ initial }: { initial?: { gross_kg?: number | null; tare_kg?: number | null } } = {}) {
  const [w, setW] = useState<{ gross_kg?: number | null; tare_kg?: number | null }>(initial ?? {});
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ name: string; kg: number | null }>).detail;
      setW((x) => ({ ...x, [d.name]: d.kg }));
    };
    window.addEventListener(WEIGHT_CHANGED_EVENT, on);
    return () => window.removeEventListener(WEIGHT_CHANGED_EVENT, on);
  }, []);
  const net = w.gross_kg != null && w.tare_kg != null ? w.gross_kg - w.tare_kg : null;
  return (
    <div className="flex items-center justify-between rounded-lg bg-[#f1faf4] px-4 py-3">
      <span className="font-bold text-ink">Net weight</span>
      <span className={`text-[36px] font-extrabold tabular-nums ${net !== null && net <= 0 ? "text-red-700" : "text-[#14532d]"}`}>
        {net === null ? "—" : `${net.toLocaleString("en-IN")} kg`}
      </span>
    </div>
  );
}
