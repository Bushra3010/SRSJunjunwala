import { NextResponse } from "next/server";
import { call, keyHash } from "@/lib/weighbridge-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/weighbridge/v1/tickets/{id}/receiving — purchase QC result for the weighbridge slip:
 * moisture, bags received / returned, bags accepted / rejected, claim. {id} is the machine's
 * ticket_ref, the PID or the ERP id. "final": true once the QC man has submitted.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const key = keyHash(req);
  if (key instanceof NextResponse) return key;
  const { id } = await params;
  return call("wb_api_ticket_receiving", { p_key_hash: key, p_ref: decodeURIComponent(id) });
}
