import { NextResponse } from "next/server";
import { body, call, fail, istTime, keyHash, toKg } from "@/lib/weighbridge-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/weighbridge/v1/tickets — list tickets.
 * Filters: rst, vehicle_no, status (comma list), direction, from, to, pending (second weight), ticket_ref, limit (≤200), offset.
 */
export async function GET(req: Request) {
  const key = keyHash(req);
  if (key instanceof NextResponse) return key;
  const q = new URL(req.url).searchParams;
  const p: Record<string, string> = {};
  for (const k of ["rst", "vehicle_no", "status", "direction", "pending", "ticket_ref", "limit", "offset"]) {
    const v = q.get(k);
    if (v !== null && v !== "") p[k] = v;
  }
  for (const k of ["from", "to"]) {
    const t = istTime(q.get(k));
    if (t === null) return fail(422, "VALIDATION", `${k} must be a date or date-time, e.g. 2026-11-23 or 2026-11-23T09:30:00+05:30`);
    if (t) p[k] = t;
  }
  // A bare date for "to" means the end of that day.
  const to = q.get("to");
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) p.to = new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86_400_000 - 1).toISOString();
  return call("wb_api_list_tickets", { p_key_hash: key, p });
}

/**
 * POST /api/weighbridge/v1/tickets — first weighing makes a new ticket.
 * Body: { rst, vehicle_no, direction: "inbound"|"outbound", gross_kg | tare_kg, vehicle_type?, weighed_at?, ticket_ref?, unit? }
 * 201 created · 200 if the same ticket_ref was sent before (nothing new is made).
 */
export async function POST(req: Request) {
  const key = keyHash(req);
  if (key instanceof NextResponse) return key;
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  // "first_weight_kg" is accepted too: gross for a purchase truck (comes in loaded), tare for a sales truck (comes in empty).
  if (b.first_weight_kg !== undefined && b.gross_kg === undefined && b.tare_kg === undefined) {
    if (b.direction === "outbound") b.tare_kg = b.first_weight_kg;
    else b.gross_kg = b.first_weight_kg;
  }
  delete b.first_weight_kg;
  const p = toKg(b, ["gross_kg", "tare_kg"]);
  if (typeof p === "string") return fail(422, "VALIDATION", p);
  const at = istTime(p.weighed_at);
  if (at === null) return fail(422, "VALIDATION", "weighed_at must be a date-time, e.g. 2026-11-23T09:30:00+05:30");
  if (at) p.weighed_at = at;
  return call("wb_api_create_ticket", { p_key_hash: key, p }, (d) => (d.result === "created" ? 201 : 200));
}
