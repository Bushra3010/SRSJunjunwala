import "server-only";
import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Shared plumbing for the weighbridge machine push API (/api/weighbridge/v1/*).
 * The machine sends "Authorization: Bearer <key>"; only the key's SHA-256 is compared,
 * inside the database (wb_api_device). The routes use the service role because there is
 * no signed-in user; every wb_api_* function checks the key first.
 * Contract for the vendor: docs/WEIGHBRIDGE_PUSH_API.md
 */

export const KEY_PREFIX = "srswb_";

export function hashKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

const HEADERS = { "cache-control": "no-store" };

export function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: HEADERS });
}

export function fail(status: number, code: string, message: string) {
  return json({ ok: false, error: { code, message } }, status);
}

/** The key's hash, or a 401 response. */
export function keyHash(req: Request): string | NextResponse {
  const auth = req.headers.get("authorization") ?? "";
  const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : (req.headers.get("x-api-key") ?? "").trim();
  if (!key.startsWith(KEY_PREFIX) || key.length < 30) {
    return fail(401, "UNAUTHORISED", "Send the machine's API key as 'Authorization: Bearer srswb_…'");
  }
  return hashKey(key);
}

function service(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

const STATUS: Record<string, number> = { UNAUTHORISED: 401, VALIDATION: 422, NOT_FOUND: 404, CONFLICT: 409 };

/** Call a wb_api_* function and turn its result or error into a response. */
export async function call(
  fn: string,
  args: Record<string, unknown>,
  okStatus: (data: Record<string, unknown>) => number = () => 200,
  extra: Record<string, unknown> = {},
) {
  const db = service();
  if (!db) return fail(503, "NOT_CONFIGURED", "The server is missing its database credentials");
  const { data, error } = await db.rpc(fn, args);
  if (error) {
    const m = /^([A-Z_]+): ([\s\S]*)$/.exec(error.message);
    if (m && STATUS[m[1]]) return fail(STATUS[m[1]], m[1], m[2]);
    return fail(500, "SERVER_ERROR", "The request could not be saved. Try again; if it keeps failing, tell the ERP team.");
  }
  const body = (data ?? {}) as Record<string, unknown>;
  return json({ ok: true, ...body, ...extra }, okStatus(body));
}

/** Parse a JSON object body, or a 400 response. */
export async function body(req: Request): Promise<Record<string, unknown> | NextResponse> {
  try {
    const b = await req.json();
    if (b && typeof b === "object" && !Array.isArray(b)) return b as Record<string, unknown>;
  } catch {
    /* falls through */
  }
  return fail(400, "BAD_JSON", "Send a JSON object with Content-Type: application/json");
}

const UNIT: Record<string, number> = { kg: 1, kgs: 1, quintal: 100, qtl: 100, q: 100, tonne: 1000, ton: 1000, t: 1000, mt: 1000 };

/**
 * Weights arrive in kg unless the body says "unit": "quintal" | "tonne".
 * Returns the body with every weight field in kg, or an error message.
 */
export function toKg(b: Record<string, unknown>, fields: string[]): Record<string, unknown> | string {
  const unit = String(b.unit ?? "kg").toLowerCase();
  const f = UNIT[unit];
  if (!f) return `unit must be kg, quintal or tonne (got "${b.unit}")`;
  const out: Record<string, unknown> = { ...b };
  for (const k of fields) {
    if (b[k] === undefined || b[k] === null || b[k] === "") continue;
    const n = typeof b[k] === "number" ? (b[k] as number) : Number(String(b[k]).replace(/,/g, ""));
    if (!Number.isFinite(n)) return `${k} must be a number`;
    out[k] = Math.round(n * f * 100) / 100;
  }
  delete out.unit;
  return out;
}

/** A date-time without an offset is taken as India time (the weighbridge clock). */
export function istTime(v: unknown): string | undefined | null {
  if (v === undefined || v === null || v === "") return undefined;
  let s = String(v).trim().replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += "T00:00:00";
  const withZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}+05:30`;
  const d = new Date(withZone);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
