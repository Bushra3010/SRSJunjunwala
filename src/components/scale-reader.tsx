"use client";

import { useEffect, useRef, useState } from "react";
import { Scale, Settings2 } from "lucide-react";
import { BAUD_RATES, printable, type ScaleSettings } from "@/lib/scale-parser";
import { BigWeight } from "@/components/big-weight";
import { changeScaleSettings as change, connectScale, disconnectScale, useScale } from "@/lib/scale-connection";

/**
 * Reads the weight straight from the weighbridge indicator plugged into this
 * computer (serial / USB-serial port) and drops it into the gross or tare box.
 * Nothing goes through the weighbridge vendor's software. Only one program can
 * hold the port, so that software must be closed while this is connected.
 */
export function ScaleReader({ targets }: { targets: { id: string; label: string; key?: "F1" | "F2" }[] }) {
  const { supported, status, error, kg, stable, quiet, raw, live } = useScale();
  const [showSettings, setShowSettings] = useState(false);

  const use = (id: string) => kg !== null && window.dispatchEvent(new CustomEvent("wb-use-weight", { detail: { id, kg } }));

  const on = status === "on";
  const canUse = live && stable && kg !== null && kg > 0;

  // F1 / F2 take the weight on the display, as on the old weighbridge screen.
  const keyed = useRef({ targets, kg, canUse });
  useEffect(() => {
    keyed.current = { targets, kg, canUse };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { targets, kg, canUse } = keyed.current;
      const t = targets.find((x) => x.key === e.key);
      if (!t) return;
      e.preventDefault();
      if (canUse && kg !== null) window.dispatchEvent(new CustomEvent("wb-use-weight", { detail: { id: t.id, kg } }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (supported === null) return null;
  if (!supported) {
    return (
      <p className="text-xs text-slate-500 sm:col-span-2">
        To read the weight straight from the weighbridge, open the ERP in Chrome or Edge on the weighbridge computer. You can still type the
        weight here.
      </p>
    );
  }

  const hint = !on
    ? "Not connected"
    : kg === null
      ? raw
        ? "Connected, but the data is not readable — check the settings"
        : "Connected — waiting for the machine"
      : quiet
        ? "No new reading from the machine"
        : stable
          ? "Stable"
          : "Settling…";

  return (
    <div className="space-y-2 sm:col-span-2">
      <div className={`flex flex-wrap items-center gap-3 rounded-lg border p-3 ${live ? "border-[#bfe3cb] bg-[#f1faf4]" : "border-line bg-canvas"}`}>
        <Scale className={`size-5 ${live ? "text-[#14632f]" : "text-muted"}`} />
        <div className="min-w-0">
          <p className="text-[12px] font-semibold text-muted">Weighbridge · direct · {hint}</p>
          <BigWeight kg={kg} />
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          {on &&
            targets.map((t) => (
              <button key={t.id} type="button" className="btn-secondary" disabled={!canUse} onClick={() => use(t.id)}>
                Use as {t.label}
                {t.key ? ` (${t.key})` : ""}
              </button>
            ))}
          {on ? (
            <button type="button" className="btn-secondary" onClick={disconnectScale}>
              Disconnect
            </button>
          ) : (
            <button type="button" className="btn-primary" disabled={status === "connecting"} onClick={connectScale}>
              {status === "connecting" ? "Connecting…" : "Connect weighbridge"}
            </button>
          )}
          <button type="button" className="btn-secondary" aria-label="Port settings" aria-expanded={showSettings} onClick={() => setShowSettings((v) => !v)}>
            <Settings2 className="size-4" />
          </button>
        </div>
      </div>
      {error && <p className="text-xs font-medium text-red-700">{error}</p>}
      {showSettings && <ScaleSettingsPanel />}
    </div>
  );
}

/** Port settings and what the machine is sending. */
export function ScaleSettingsPanel() {
  const { settings, raw } = useScale();
  return (
        <div className="space-y-3 rounded-lg border border-line p-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            <Pick label="Baud rate" value={settings.baudRate} options={BAUD_RATES} onChange={(v) => change({ baudRate: Number(v) })} />
            <Pick label="Data bits" value={settings.dataBits} options={[8, 7]} onChange={(v) => change({ dataBits: Number(v) as 7 | 8 })} />
            <Pick label="Parity" value={settings.parity} options={["none", "even", "odd"]} onChange={(v) => change({ parity: v as ScaleSettings["parity"] })} />
            <Pick label="Stop bits" value={settings.stopBits} options={[1, 2]} onChange={(v) => change({ stopBits: Number(v) as 1 | 2 })} />
            <Pick
              label="Number format"
              value={settings.format}
              options={["auto", "normal", "reversed"]}
              onChange={(v) => change({ format: v as ScaleSettings["format"] })}
            />
          </div>
          <div>
            <p className="label">What the machine is sending</p>
            <pre className="overflow-x-auto rounded bg-slate-900 p-2 text-[11px] leading-4 text-slate-100">{raw ? printable(raw) : "Nothing received yet"}</pre>
            <p className="mt-1 text-xs text-slate-500">
              If the weight above does not match the display on the machine, try “reversed” or “normal”. Garbled text here means the baud rate or
              parity is wrong.
            </p>
          </div>
        </div>
  );
}

function Pick({ label, value, options, onChange }: { label: string; value: string | number; options: (string | number)[]; onChange: (v: string) => void }) {
  return (
    <label className="block">
      <span className="label">{label}</span>
      <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </label>
  );
}
