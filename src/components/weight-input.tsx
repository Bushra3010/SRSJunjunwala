"use client";

import { useEffect, useState } from "react";
import { MANUAL_UNLOCK_EVENT } from "@/lib/weighing-charges";

/** Fired on the window when a weight box changes: { name, kg }. */
export const WEIGHT_CHANGED_EVENT = "wb-weight-changed";

/**
 * A weight entered in quintals that posts kilograms.
 *
 * Everything the client reads and types is in quintals (1 q = 100 kg), but the
 * database, the RPCs and every server action still work in kilograms. The
 * visible field carries no name, so only the hidden kilogram field is
 * submitted — the server side needs no change and no conversion can be missed.
 */
export function WeightInput({
  id,
  name,
  label,
  defaultKg,
  required,
  min = "0",
  locked: lockedProp,
  big,
}: {
  id: string;
  name: string;
  label: string;
  /** Stored value in kilograms; shown as quintals. */
  defaultKg?: string | number | null;
  required?: boolean;
  min?: string;
  /** The weight can only come from the weighbridge; typing needs the administrator's password (ManualUnlock). */
  locked?: boolean;
  /** Larger figures, for the weighing screen. */
  big?: boolean;
}) {
  const [q, setQ] = useState(defaultKg == null || defaultKg === "" ? "" : String(Number(defaultKg) / 100));
  // The live weighbridge reading can fill this box ("Use as gross / tare" in LiveWeight).
  useEffect(() => {
    const onUse = (e: Event) => {
      const d = (e as CustomEvent<{ id: string; kg: number }>).detail;
      if (d?.id === id) setQ(String(Math.round(d.kg) / 100));
    };
    window.addEventListener("wb-use-weight", onUse);
    return () => window.removeEventListener("wb-use-weight", onUse);
  }, [id]);
  const [unlocked, setUnlocked] = useState(false);
  useEffect(() => {
    const on = () => setUnlocked(true);
    window.addEventListener(MANUAL_UNLOCK_EVENT, on);
    return () => window.removeEventListener(MANUAL_UNLOCK_EVENT, on);
  }, []);
  const locked = !!lockedProp && !unlocked;
  const n = Number(q);
  const valid = q.trim() !== "" && Number.isFinite(n);
  // 2 decimal places of a quintal is 1 kg / 100, which is finer than any scale here.
  const kgValue = valid ? Math.round(n * 10000) / 100 : "";

  useEffect(() => {
    window.dispatchEvent(new CustomEvent(WEIGHT_CHANGED_EVENT, { detail: { name, kg: kgValue === "" ? null : kgValue } }));
  }, [name, kgValue]);

  return (
    <div>
      <label className="label" htmlFor={id}>
        {label} (q){required ? " *" : ""}
        {locked ? " · locked" : ""}
      </label>
      <input
        id={id}
        type="number"
        inputMode="decimal"
        min={min}
        step="0.01"
        required={required}
        className={`input${locked ? " bg-slate-100" : ""}${big ? " h-16 text-[32px] font-extrabold text-ink tabular-nums" : ""}`}
        readOnly={locked}
        title={locked ? "Locked. The weight comes from the weighbridge; typing needs the administrator's password." : undefined}
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <input type="hidden" name={name} value={kgValue} />
      <p className="mt-1 text-xs text-slate-500 tabular-nums">
        {valid ? `= ${kgValue.toLocaleString("en-IN", { maximumFractionDigits: 2 })} kg` : "Quintals — 1 q = 100 kg"}
      </p>
    </div>
  );
}
