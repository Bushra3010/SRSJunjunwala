/**
 * Reads a weight out of the text a weighbridge indicator sends on its serial port.
 *
 * Indicators send the same short frame several times a second. The layouts seen
 * in the field differ only in the wrapping, so one tolerant reader covers them:
 *
 *   "+012340\r\n"   "ST,GS,+  12340 kg\r\n"   "\x02 12340\x03"   plain, frame ends in CR/LF/ETX
 *   "=04321000=04321000"                                          digits reversed, "=" between frames
 *
 * The reversed layout ("=" then the reading back to front, e.g. 12340 kg sent as
 * "04321000") is what most 2400-baud indicators send in continuous mode.
 */

export type NumberFormat = "auto" | "normal" | "reversed";

export type ScaleSettings = {
  baudRate: number;
  dataBits: 7 | 8;
  parity: "none" | "even" | "odd";
  stopBits: 1 | 2;
  flowControl: "none" | "hardware";
  format: NumberFormat;
};

/** As set on the weighbridge PC: 2400 baud, 8 data bits, no parity, 1 stop bit, no handshaking. */
export const DEFAULT_SCALE_SETTINGS: ScaleSettings = {
  baudRate: 2400,
  dataBits: 8,
  parity: "none",
  stopBits: 1,
  flowControl: "none",
  format: "auto",
};

export const BAUD_RATES = [600, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];

/** The longest run of digits in a frame, with its sign; null when the frame has no number. */
export function weightIn(frame: string, reversed: boolean): number | null {
  const text = reversed ? [...frame].reverse().join("") : frame;
  let best: RegExpMatchArray | null = null;
  for (const m of text.matchAll(/([-+])?\s*(\d+(?:\.\d+)?)/g)) {
    if (!best || m[2].length > best[2].length) best = m;
  }
  if (!best) return null;
  const n = Number(best[2]);
  if (!Number.isFinite(n)) return null;
  return best[1] === "-" ? -n : n;
}

const END = /[\r\n\x02\x03=]/;

/** Feed it text as it arrives; it returns the weights of every complete frame in that text. */
export function createScaleParser(format: NumberFormat = "auto") {
  let buf = "";
  // In auto mode the reversed layout is a stream cut by "=" alone. A line ending
  // means "=" is just part of a plain frame ("N.W.= 12340 kg").
  let sawEquals = false;
  let sawLineEnd = false;
  return {
    push(chunk: string): number[] {
      const out: number[] = [];
      buf += chunk;
      for (;;) {
        const at = buf.search(END);
        if (at < 0) break;
        const frame = buf.slice(0, at);
        if (buf[at] === "=") sawEquals = true;
        else sawLineEnd = true;
        buf = buf.slice(at + 1);
        if (!frame.trim()) continue;
        const reversed = format === "reversed" || (format === "auto" && sawEquals && !sawLineEnd);
        const w = weightIn(frame, reversed);
        if (w !== null) out.push(w);
      }
      // A stream with no frame ending at all: never let the buffer grow without limit.
      if (buf.length > 256) buf = buf.slice(-64);
      return out;
    },
  };
}

/** Control characters made visible, for the "what the machine is sending" view. */
export function printable(raw: string): string {
  const names: Record<number, string> = { 2: "<STX>", 3: "<ETX>", 10: "<LF>", 13: "<CR>" };
  let s = "";
  for (const ch of raw) {
    const c = ch.charCodeAt(0);
    s += names[c] ?? (c < 32 || c > 126 ? `<${c.toString(16).padStart(2, "0")}>` : ch);
  }
  return s;
}
