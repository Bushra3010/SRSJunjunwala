import { useEffect, useSyncExternalStore } from "react";
import { DEFAULT_SCALE_SETTINGS, createScaleParser, type ScaleSettings } from "@/lib/scale-parser";

/** The part of the Web Serial API used here (Chrome and Edge on a computer). */
type SerialPortLike = {
  readable: ReadableStream<Uint8Array> | null;
  open(o: { baudRate: number; dataBits: number; parity: string; stopBits: number; flowControl: string }): Promise<void>;
  close(): Promise<void>;
};
type SerialLike = { requestPort(): Promise<SerialPortLike>; getPorts(): Promise<SerialPortLike[]> };

const serialApi = (): SerialLike | null =>
  typeof navigator !== "undefined" && "serial" in navigator ? (navigator as unknown as { serial: SerialLike }).serial : null;

const SETTINGS_KEY = "wb-scale-settings";
const AUTO_KEY = "wb-scale-auto";
/** The reading must hold still this long before it can be used. */
const STABLE_MS = 1000;
/** No frame for this long means the machine has gone quiet. */
const QUIET_MS = 3000;
/** No word from the tab holding the port for this long means that tab is gone. */
const REMOTE_LOST_MS = 5000;

export type ScaleState = {
  /** null until the browser has been checked. */
  supported: boolean | null;
  status: "off" | "connecting" | "on";
  error: string;
  kg: number | null;
  stable: boolean;
  quiet: boolean;
  raw: string;
  settings: ScaleSettings;
};

const INITIAL: ScaleState = { supported: null, status: "off", error: "", kg: null, stable: false, quiet: false, raw: "", settings: DEFAULT_SCALE_SETTINGS };

/*
 * One connection for the whole page, kept while the operator moves between screens.
 * Only one tab can hold the port, so the tab that has it passes the readings to the
 * other ERP tabs of this browser.
 */
type Reading = Pick<ScaleState, "kg" | "stable" | "quiet" | "raw">;
type Message = { t: "reading"; reading: Reading } | { t: "off" } | { t: "hello" } | { t: "stop" } | { t: "settings" };

let state = INITIAL;
const listeners = new Set<() => void>();
let session: { stop: () => Promise<void> } | null = null;
let connecting = false;
let lastFrameAt = 0;
/** When the tab holding the port was last heard; 0 when no other tab holds it. */
let remoteAt = 0;
let retries = 0;
let channel: BroadcastChannel | null = null;
let started = false;

function set(patch: Partial<ScaleState>) {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}
const send = (m: Message) => channel?.postMessage(m);
const sendReading = () => send({ t: "reading", reading: { kg: state.kg, stable: state.stable, quiet: state.quiet, raw: state.raw } });

function loadSettings(): ScaleSettings {
  try {
    return { ...DEFAULT_SCALE_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") };
  } catch {
    return DEFAULT_SCALE_SETTINGS;
  }
}

async function closePort() {
  const s = session;
  session = null;
  if (s) await s.stop();
}

async function openPort(port: SerialPortLike, silent = false) {
  if (connecting) return;
  connecting = true;
  try {
    await closePort();
    const cfg = state.settings;
    set({ error: "", status: "connecting" });
    try {
      await port.open({ baudRate: cfg.baudRate, dataBits: cfg.dataBits, parity: cfg.parity, stopBits: cfg.stopBits, flowControl: cfg.flowControl });
    } catch (e) {
      // Another ERP tab may have taken the port meanwhile; its readings then arrive here.
      if (remoteAt) set({ status: "on" });
      else
        set({
          status: "off",
          error: silent
            ? ""
            : `Could not open the port. Close the old weighbridge software (only one program can use the port), then try again. (${e instanceof Error ? e.message : e})`,
        });
      return;
    }
    remoteAt = 0;
    read(port, cfg);
    localStorage.setItem(AUTO_KEY, "1");
    set({ status: "on", kg: null, stable: false, quiet: false, raw: "" });
    sendReading();
  } finally {
    connecting = false;
  }
}

function read(port: SerialPortLike, cfg: ScaleSettings) {
  const parser = createScaleParser(cfg.format);
  let stopping = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let last: number | null = null;
  let sameSince = 0;
  let tail = "";
  lastFrameAt = Date.now();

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
          const now = Date.now();
          const patch: Partial<ScaleState> = { raw: tail };
          for (const w of parser.push(text)) {
            if (w !== last) {
              last = w;
              sameSince = now;
            }
            lastFrameAt = now;
            patch.kg = w;
            patch.stable = now - sameSince >= STABLE_MS;
            patch.quiet = false;
          }
          set(patch);
          sendReading();
        }
      } catch {
        // A framing or parity error ends this reader only; the port stays open and the loop takes a new one.
      } finally {
        reader.releaseLock();
        reader = null;
      }
    }
    await port.close().catch(() => {});
    if (!stopping) {
      // The cable was pulled or the port died.
      session = null;
      set({ status: "off", kg: null, stable: false, error: "The weighbridge was disconnected. Check the cable and connect again." });
      send({ t: "off" });
    }
  })();

  session = {
    stop: async () => {
      stopping = true;
      await reader?.cancel().catch(() => {});
      await loop;
      set({ status: "off", kg: null, stable: false });
    },
  };
}

/** Reopen the port this computer already allowed, without asking. */
async function autoConnect(silent: boolean) {
  if (session || remoteAt || localStorage.getItem(AUTO_KEY) !== "1") return;
  const ports = (await serialApi()?.getPorts().catch(() => [])) ?? [];
  if (ports.length === 1 && !session && !remoteAt) await openPort(ports[0], silent);
}

async function applySettings() {
  set({ settings: loadSettings() });
  if (!session) return;
  const ports = (await serialApi()?.getPorts().catch(() => [])) ?? [];
  if (ports.length === 1) await openPort(ports[0]);
}

function onMessage(m: Message) {
  if (m.t === "hello") {
    if (session) sendReading();
  } else if (m.t === "stop") {
    if (session) closePort().then(() => send({ t: "off" }));
  } else if (m.t === "settings") {
    applySettings();
  } else if (session) {
    return; // this tab reads the port itself
  } else if (m.t === "reading") {
    remoteAt = Date.now();
    set({ status: "on", error: "", ...m.reading });
  } else {
    remoteAt = 0;
    set({ status: "off", kg: null, stable: false });
  }
}

function tick() {
  const now = Date.now();
  if (session) {
    const quiet = now - lastFrameAt > QUIET_MS;
    if (quiet !== state.quiet) set({ quiet });
    sendReading();
  } else if (remoteAt && now - remoteAt > REMOTE_LOST_MS) {
    // The tab that held the port was closed: take over from it.
    remoteAt = 0;
    retries = 3;
    set({ status: "off", kg: null, stable: false });
  } else if (remoteAt && now - remoteAt > QUIET_MS && !state.quiet) {
    set({ quiet: true });
  }
  if (!session && !remoteAt && !connecting && retries > 0) {
    retries--;
    autoConnect(true);
  }
}

function start() {
  if (started) return;
  started = true;
  const supported = !!serialApi();
  set({ supported });
  if (!supported) return;
  set({ settings: loadSettings() });
  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel("wb-scale");
    channel.onmessage = (e) => onMessage(e.data as Message);
    send({ t: "hello" });
  }
  setInterval(tick, 1000);
  // Give another tab time to answer before opening the port here.
  setTimeout(() => autoConnect(false), 500);
}

/** Ask the operator for the port, then connect. */
export async function connectScale() {
  const serial = serialApi();
  if (!serial) return;
  let port: SerialPortLike;
  try {
    port = await serial.requestPort();
  } catch {
    return; // the operator closed the port picker
  }
  await openPort(port);
}

export async function disconnectScale() {
  localStorage.removeItem(AUTO_KEY);
  retries = 0;
  if (session) {
    await closePort();
    send({ t: "off" });
  } else send({ t: "stop" });
}

export async function changeScaleSettings(patch: Partial<ScaleSettings>) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...state.settings, ...patch }));
  send({ t: "settings" });
  await applySettings();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

/** The weighbridge indicator plugged into this computer, shared by every screen. */
export function useScale() {
  const s = useSyncExternalStore(
    subscribe,
    () => state,
    () => INITIAL,
  );
  useEffect(start, []);
  return { ...s, live: s.status === "on" && s.kg !== null && !s.quiet };
}
