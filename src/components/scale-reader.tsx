"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Scale, Settings2 } from "lucide-react";
import { BAUD_RATES, DEFAULT_SCALE_SETTINGS, createScaleParser, printable, type ScaleSettings } from "@/lib/scale-parser";

/** The part of the Web Serial API used here (Chrome and Edge on a computer). */
type SerialPortLike = {
  readable: ReadableStream<Uint8Array> | null;
  open(o: { baudRate: number; dataBits: number; parity: string; stopBits: number; flowControl: string }): Promise<void>;
  close(): Promise<void>;
};
type SerialLike = {
  requestPort(): Promise<SerialPortLike>;
  getPorts(): Promise<SerialPortLike[]>;
  addEventListener(type: "disconnect", fn: () => void): void;
  removeEventListener(type: "disconnect", fn: () => void): void;
};
const serialApi = (): SerialLike | null =>
  typeof navigator !== "undefined" && "serial" in navigator ? (navigator as unknown as { serial: SerialLike }).serial : null;

const SETTINGS_KEY = "wb-scale-settings";
const AUTO_KEY = "wb-scale-auto";
/** The reading must hold still this long before it can be used. */
const STABLE_MS = 1000;
/** No frame for this long means the machine has gone quiet. */
const QUIET_MS = 3000;

function loadSettings(): ScaleSettings {
  try {
    return { ...DEFAULT_SCALE_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") };
  } catch {
    return DEFAULT_SCALE_SETTINGS;
  }
}

/**
 * Reads the weight straight from the weighbridge indicator plugged into this
 * computer (serial / USB-serial port) and drops it into the gross or tare box.
 * Nothing goes through the weighbridge vendor's software. Only one program can
 * hold the port, so that software must be closed while this is connected.
 */
export function ScaleReader({ targets }: { targets: { id: string; label: string; key?: "F1" | "F2" }[] }) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [status, setStatus] = useState<"off" | "connecting" | "on">("off");
  const [error, setError] = useState("");
  const [kg, setKg] = useState<number | null>(null);
  const [stable, setStable] = useState(false);
  const [quiet, setQuiet] = useState(false);
  const [raw, setRaw] = useState("");
  const [settings, setSettings] = useState<ScaleSettings>(DEFAULT_SCALE_SETTINGS);
  const [showSettings, setShowSettings] = useState(false);

  const settingsRef = useRef(settings);
  const session = useRef<{ stop: () => Promise<void> } | null>(null);

  const disconnect = useCallback(async () => {
    const s = session.current;
    session.current = null;
    if (s) await s.stop();
  }, []);

  const connect = useCallback(
    async (port: SerialPortLike) => {
      await disconnect();
      const cfg = settingsRef.current;
      setError("");
      setStatus("connecting");
      try {
        await port.open({ baudRate: cfg.baudRate, dataBits: cfg.dataBits, parity: cfg.parity, stopBits: cfg.stopBits, flowControl: cfg.flowControl });
      } catch (e) {
        setStatus("off");
        setError(
          `Could not open the port. Close the old weighbridge software (only one program can use the port), then try again. (${e instanceof Error ? e.message : e})`,
        );
        return;
      }

      const parser = createScaleParser(cfg.format);
      let stopping = false;
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let last: number | null = null;
      let sameSince = 0;
      let lastFrameAt = Date.now();
      let tail = "";

      const watchdog = setInterval(() => setQuiet(Date.now() - lastFrameAt > QUIET_MS), 1000);

      const loop = (async () => {
        while (port.readable && !stopping) {
          reader = port.readable.getReader();
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              if (!value) continue;
              // Weights are plain ASCII; dropping the top bit also reads a 7-bit machine on an 8-bit port.
              let text = "";
              for (const b of value) text += String.fromCharCode(b & 0x7f);
              tail = (tail + text).slice(-160);
              setRaw(tail);
              const now = Date.now();
              for (const w of parser.push(text)) {
                if (w !== last) {
                  last = w;
                  sameSince = now;
                }
                lastFrameAt = now;
                setKg(w);
                setStable(now - sameSince >= STABLE_MS);
                setQuiet(false);
              }
            }
          } catch {
            // A framing or parity error ends this reader only; the port stays open and the loop takes a new one.
          } finally {
            reader.releaseLock();
            reader = null;
          }
        }
        clearInterval(watchdog);
        await port.close().catch(() => {});
        if (!stopping) {
          // The cable was pulled or the port died.
          session.current = null;
          setStatus("off");
          setKg(null);
          setError("The weighbridge was disconnected. Check the cable and connect again.");
        }
      })();

      session.current = {
        stop: async () => {
          stopping = true;
          await reader?.cancel().catch(() => {});
          await loop;
          setStatus("off");
          setKg(null);
          setStable(false);
        },
      };
      localStorage.setItem(AUTO_KEY, "1");
      setStatus("on");
    },
    [disconnect],
  );

  // On load: read saved settings, and reconnect to the port this computer already allowed.
  useEffect(() => {
    const serial = serialApi();
    setSupported(!!serial);
    if (!serial) return;
    const saved = loadSettings();
    settingsRef.current = saved;
    setSettings(saved);
    const t = setTimeout(async () => {
      if (localStorage.getItem(AUTO_KEY) !== "1") return;
      const ports = await serial.getPorts().catch(() => []);
      if (ports.length === 1) connect(ports[0]);
    }, 300);
    return () => {
      clearTimeout(t);
      disconnect();
    };
  }, [connect, disconnect]);

  const choosePort = async () => {
    const serial = serialApi();
    if (!serial) return;
    let port: SerialPortLike;
    try {
      port = await serial.requestPort();
    } catch {
      return; // the operator closed the port picker
    }
    await connect(port);
  };

  const turnOff = async () => {
    localStorage.removeItem(AUTO_KEY);
    await disconnect();
  };

  const change = async (patch: Partial<ScaleSettings>) => {
    const next = { ...settingsRef.current, ...patch };
    settingsRef.current = next;
    setSettings(next);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    // Apply at once when a port is already open.
    if (session.current) {
      const ports = (await serialApi()?.getPorts().catch(() => [])) ?? [];
      if (ports.length === 1) await connect(ports[0]);
    }
  };

  const use = (id: string) => kg !== null && window.dispatchEvent(new CustomEvent("wb-use-weight", { detail: { id, kg } }));

  const on = status === "on";
  const live = on && kg !== null && !quiet;
  const canUse = live && stable && kg > 0;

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
          <p className="text-[22px] font-extrabold tabular-nums text-ink">
            {kg === null ? "—" : `${(kg / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} q`}
            {kg !== null && <span className="ml-2 text-[13px] font-semibold text-muted">{kg.toLocaleString("en-IN")} kg</span>}
          </p>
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
            <button type="button" className="btn-secondary" onClick={turnOff}>
              Disconnect
            </button>
          ) : (
            <button type="button" className="btn-primary" disabled={status === "connecting"} onClick={choosePort}>
              {status === "connecting" ? "Connecting…" : "Connect weighbridge"}
            </button>
          )}
          <button type="button" className="btn-secondary" aria-label="Port settings" aria-expanded={showSettings} onClick={() => setShowSettings((v) => !v)}>
            <Settings2 className="size-4" />
          </button>
        </div>
      </div>
      {error && <p className="text-xs font-medium text-red-700">{error}</p>}
      {showSettings && (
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
      )}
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
