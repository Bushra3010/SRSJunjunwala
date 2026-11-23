import { NextResponse } from "next/server";
import { body, call, fail, keyHash, toKg } from "@/lib/weighbridge-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/weighbridge/v1/tickets/{id} — {id} is the ERP id, the PID (PID-000123) or the machine's ticket_ref. */
export async function GET(req: Request, { params }: Ctx) {
  const key = keyHash(req);
  if (key instanceof NextResponse) return key;
  const { id } = await params;
  return call("wb_api_get_ticket", { p_key_hash: key, p_ref: decodeURIComponent(id) });
}

/**
 * PUT /api/weighbridge/v1/tickets/{id} — second weighing.
 * Body: { second_weight_kg } (fills whichever weight is missing) or { gross_kg } / { tare_kg }; unit? vehicle_type?
 * 200 completed · 200 unchanged (same weight sent again) · 409 if a different weight is already recorded.
 */
export async function PUT(req: Request, { params }: Ctx) {
  const key = keyHash(req);
  if (key instanceof NextResponse) return key;
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  const p = toKg(b, ["second_weight_kg", "gross_kg", "tare_kg"]);
  if (typeof p === "string") return fail(422, "VALIDATION", p);
  const { id } = await params;
  return call("wb_api_update_ticket", { p_key_hash: key, p_ref: decodeURIComponent(id), p });
}

export const PATCH = PUT;
