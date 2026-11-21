import "server-only";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Weighbridge machine integration.
 *
 * The vendor serves a read-only GET endpoint listing weighing records; this
 * module fetches a window of them, checks each one, converts the units and
 * hands it to public.wb_import_ticket(), which is idempotent — polling the
 * same record twice changes nothing the second time.
 *
 * The vendor contract is documented in docs/WEIGHBRIDGE_API.md.
 */

/** Weight units the vendor may report in. Everything is stored in kg. */
export type WeightUnit = "kg" | "quintal" | "tonne" | "lb";

const TO_KG: Record<WeightUnit, number> = {
  kg: 1,
  quintal: 100,
  tonne: 1000,
  lb: 0.45359237,
};

export type FeedConfig = {
  /** Vendor endpoint, e.g. https://weighbridge.example.com/api/v1/weighments */
  url: string;
  /** Sent as "Authorization: Bearer <token>". */
  token: string;
  /** Unit the vendor reports weights in. Confirm with the vendor before go-live. */
  unit: WeightUnit;
  /** IANA zone for the vendor's date/time fields when they carry no offset. */
  timezone: string;
  /** Direction to use while the vendor has no direction field. */
  defaultDirection: "inbound" | "outbound";
  /** How far back to ask for on each poll. */
  lookbackMinutes: number;
  /** Give up on a slow vendor rather than hold the request open. */
  timeoutMs: number;
};

export function feedConfigFromEnv(env: NodeJS.ProcessEnv = process.env): FeedConfig | null {
  const url = env.WEIGHBRIDGE_API_URL;
  const token = env.WEIGHBRIDGE_API_TOKEN;
  if (!url || !token) return null;
  const unit = (env.WEIGHBRIDGE_UNIT ?? "kg") as WeightUnit;
  return {
    url,
    token,
    unit: unit in TO_KG ? unit : "kg",
    timezone: env.WEIGHBRIDGE_TIMEZONE ?? "Asia/Kolkata",
    defaultDirection: env.WEIGHBRIDGE_DIRECTION === "outbound" ? "outbound" : "inbound",
    lookbackMinutes: Number(env.WEIGHBRIDGE_LOOKBACK_MINUTES ?? 1440) || 1440,
    timeoutMs: Number(env.WEIGHBRIDGE_TIMEOUT_MS ?? 15000) || 15000,
  };
}

/**
 * One weighing record as the vendor sends it. Weights arrive as a number or a
 * numeric string; a truck that has only been weighed once sends its second
 * weight as null, and the record comes back filled in on a later poll.
 */
const num = z.union([z.number(), z.string()]).nullish().transform((v) => {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : null;
});

export const VendorRecord = z.object({
  rst_no: z.union([z.number(), z.string()]),
  vehicle_number: z.string().min(1),
  vehicle_type: z.string().nullish(),
  material: z.string().nullish(),
  gross_weight: num,
  gross_date: z.string().nullish(),
  gross_time: z.string().nullish(),
  net_weight: num,
  net_date: z.string().nullish(),
  net_time: z.string().nullish(),
  tare_weight: num,
  /** Optional, and the reason the direction assumption exists until it is added. */
  direction: z.enum(["inbound", "outbound"]).nullish(),
  /** Optional vendor-side id. When present it is what makes a re-poll idempotent. */
  ticket_no: z.union([z.number(), z.string()]).nullish(),
});
export type VendorRecord = z.infer<typeof VendorRecord>;

/** Either a bare array or {data:[...]} / {records:[...]} / {weighments:[...]}. */
export const VendorResponse = z.union([
  z.array(z.unknown()),
  z.object({ data: z.array(z.unknown()) }),
  z.object({ records: z.array(z.unknown()) }),
  z.object({ weighments: z.array(z.unknown()) }),
]);

export function recordsOf(body: unknown): unknown[] {
  const parsed = VendorResponse.safeParse(body);
  if (!parsed.success) return [];
  const v = parsed.data;
  if (Array.isArray(v)) return v;
  if ("data" in v) return v.data;
  if ("records" in v) return v.records;
  return v.weighments;
}

const OFFSETS: Record<string, string> = { "Asia/Kolkata": "+05:30", UTC: "Z" };

/**
 * "2026-11-22" + "16:07:42" -> an ISO instant. The vendor's fields carry no
 * offset, so the configured zone supplies one. Returns null if unparseable —
 * the caller then falls back to the time the record was read.
 */
export function toInstant(date: string | null | undefined, time: string | null | undefined, timezone: string): string | null {
  if (!date) return null;
  const d = date.trim();
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(d)
    ? d
    : /^(\d{2})[/-](\d{2})[/-](\d{4})$/.test(d)
      ? d.replace(/^(\d{2})[/-](\d{2})[/-](\d{4})$/, "$3-$2-$1")
      : null;
  if (!iso) return null;
  const t = (time ?? "00:00:00").trim();
  const hhmmss = /^\d{2}:\d{2}(:\d{2})?$/.test(t) ? (t.length === 5 ? `${t}:00` : t) : "00:00:00";
  const offset = OFFSETS[timezone] ?? "+05:30";
  const stamp = new Date(`${iso}T${hhmmss}${offset}`);
  return Number.isNaN(stamp.getTime()) ? null : stamp.toISOString();
}

export const toKg = (value: number | null, unit: WeightUnit): number | null =>
  value == null ? null : Math.round(value * TO_KG[unit] * 100) / 100;

export type ImportPayload = {
  rst: number;
  vehicle_no: string;
  direction: "inbound" | "outbound";
  gross_kg: number | null;
  tare_kg: number | null;
  weighed_at: string;
  ticket_ref: string | null;
  vehicle_type: string | null;
  material: string | null;
};

/**
 * Vendor record -> what wb_import_ticket() expects.
 *
 * Tare is taken as sent. When the vendor sends only gross and net, tare is
 * derived (gross - net); the pair is never trusted over an explicit tare.
 */
export function toPayload(r: VendorRecord, cfg: FeedConfig): ImportPayload | { error: string } {
  const rst = Number(String(r.rst_no).replace(/[^\d]/g, ""));
  if (!Number.isInteger(rst) || rst <= 0) return { error: `rst_no "${r.rst_no}" is not a positive whole number` };

  const vehicle = r.vehicle_number.trim().toUpperCase();
  if (!vehicle.replace(/[^A-Z0-9]/g, "")) return { error: "vehicle_number has no letters or digits" };

  const gross = toKg(r.gross_weight, cfg.unit);
  let tare = toKg(r.tare_weight, cfg.unit);
  const net = toKg(r.net_weight, cfg.unit);
  if (tare == null && gross != null && net != null) tare = Math.round((gross - net) * 100) / 100;
  if (gross == null && tare == null) return { error: "record has neither gross nor tare" };
  if (gross != null && tare != null && gross <= tare) return { error: `gross (${gross} kg) must be greater than tare (${tare} kg)` };

  // The first weighing dates the ticket; net_date/net_time is the second one.
  const weighedAt =
    toInstant(r.gross_date, r.gross_time, cfg.timezone) ??
    toInstant(r.net_date, r.net_time, cfg.timezone) ??
    new Date().toISOString();

  return {
    rst,
    vehicle_no: vehicle,
    direction: r.direction ?? cfg.defaultDirection,
    gross_kg: gross,
    tare_kg: tare,
    weighed_at: weighedAt,
    ticket_ref: r.ticket_no == null ? null : `WB-${String(r.ticket_no).trim()}`,
    vehicle_type: r.vehicle_type?.trim() || null,
    material: r.material?.trim() || null,
  };
}

export type SyncResult = {
  fetched: number;
  created: number;
  completed: number;
  unchanged: number;
  skipped: number;
  rejected: number;
  conflicts: number;
  problems: { rst?: string | number; vehicle?: string; reason: string }[];
};

/** Fetch one window from the vendor and feed every record through the RPC. */
export async function syncWeighbridge(supabase: SupabaseClient, cfg: FeedConfig, now = new Date()): Promise<SyncResult> {
  const out: SyncResult = { fetched: 0, created: 0, completed: 0, unchanged: 0, skipped: 0, rejected: 0, conflicts: 0, problems: [] };

  const from = new Date(now.getTime() - cfg.lookbackMinutes * 60_000);
  const url = new URL(cfg.url);
  url.searchParams.set("from", from.toISOString());
  url.searchParams.set("to", now.toISOString());

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${cfg.token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(cfg.timeoutMs),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Weighbridge feed returned ${res.status} ${res.statusText}`);

  const rows = recordsOf(await res.json());
  out.fetched = rows.length;

  for (const row of rows) {
    const parsed = VendorRecord.safeParse(row);
    if (!parsed.success) {
      out.rejected++;
      out.problems.push({ reason: parsed.error.issues[0]?.message ?? "record did not match the agreed shape" });
      continue;
    }
    const payload = toPayload(parsed.data, cfg);
    if ("error" in payload) {
      out.rejected++;
      out.problems.push({ rst: parsed.data.rst_no, vehicle: parsed.data.vehicle_number, reason: payload.error });
      continue;
    }
    const { data, error } = await supabase.rpc("wb_import_ticket", { p: payload });
    if (error) {
      out.rejected++;
      out.problems.push({ rst: payload.rst, vehicle: payload.vehicle_no, reason: error.message });
      continue;
    }
    const action = (data as { action?: string; reason?: string } | null)?.action;
    if (action === "created") out.created++;
    else if (action === "completed") out.completed++;
    else if (action === "unchanged") out.unchanged++;
    else if (action === "skipped") out.skipped++;
    else if (action === "conflict") {
      out.conflicts++;
      out.problems.push({ rst: payload.rst, vehicle: payload.vehicle_no, reason: (data as { reason?: string }).reason ?? "conflict" });
    } else {
      out.rejected++;
      out.problems.push({ rst: payload.rst, vehicle: payload.vehicle_no, reason: (data as { reason?: string } | null)?.reason ?? "rejected" });
    }
  }
  return out;
}
