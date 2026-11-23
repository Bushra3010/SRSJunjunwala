import { NextResponse } from "next/server";
import { body, call, fail, istTime, keyHash, toKg } from "@/lib/weighbridge-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/weighbridge/v1/live — the scale's current reading, shown live on the ERP capture screen.
 * Body: { weight_kg, stable?: boolean, read_at?, unit? }. Send it as often as every second; only the latest is kept.
 */
export async function POST(req: Request) {
  const key = keyHash(req);
  if (key instanceof NextResponse) return key;
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  const p = toKg(b, ["weight_kg"]);
  if (typeof p === "string") return fail(422, "VALIDATION", p);
  const at = istTime(p.read_at);
  if (at === null) return fail(422, "VALIDATION", "read_at must be a date-time");
  if (at) p.read_at = at;
  return call("wb_api_live", { p_key_hash: key, p });
}
