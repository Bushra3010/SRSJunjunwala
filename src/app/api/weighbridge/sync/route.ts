import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { errorMessage } from "@/lib/format";
import { feedConfigFromEnv, syncWeighbridge } from "@/lib/weighbridge-feed";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/weighbridge/sync — pull the latest weighings from the vendor and
 * raise or complete the matching tickets.
 *
 * Called by the scheduler (Vercel cron or the vendor's own trigger), not by a
 * browser. Authorised with WEIGHBRIDGE_SYNC_SECRET as a bearer token, and it
 * talks to the database with the service role because wb_import_ticket() runs
 * without a signed-in user.
 *
 * Safe to call as often as you like: wb_import_ticket() is idempotent.
 */
export async function POST(req: Request) {
  const secret = process.env.WEIGHBRIDGE_SYNC_SECRET;
  if (!secret) {
    return NextResponse.json({ ok: false, error: "WEIGHBRIDGE_SYNC_SECRET is not set" }, { status: 503 });
  }
  const auth = req.headers.get("authorization") ?? "";
  const offered = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  // Length-independent comparison is not needed here, but avoid leaking which half matched.
  if (offered.length !== secret.length || offered !== secret) {
    return NextResponse.json({ ok: false, error: "Unauthorised" }, { status: 401 });
  }

  const cfg = feedConfigFromEnv();
  if (!cfg) {
    return NextResponse.json({ ok: false, error: "WEIGHBRIDGE_API_URL / WEIGHBRIDGE_API_TOKEN are not set" }, { status: 503 });
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    return NextResponse.json({ ok: false, error: "Supabase service credentials are not set" }, { status: 503 });
  }

  try {
    const supabase = createClient(url, serviceKey, { auth: { persistSession: false } });
    const result = await syncWeighbridge(supabase, cfg);
    return NextResponse.json({ ok: true, ...result }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ ok: false, error: errorMessage(e as { message?: string }) }, { status: 502 });
  }
}
