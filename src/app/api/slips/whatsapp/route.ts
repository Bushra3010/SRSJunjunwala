import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { SLIP_SENDERS, hasAnyRole } from "@/lib/roles";
import { SLIP_SELECT, brokerMessage, waPhone, type Slip } from "@/lib/slips";
import { slipLink } from "@/lib/slips-server";

/**
 * GET /api/slips/whatsapp?ids=a,b,c — opens WhatsApp to the broker with those slips in one
 * message (a link, so it can open in a new tab). Each slip's send is logged.
 */
export async function GET(req: Request) {
  const session = await getSession();
  if (!session?.profile?.active || !hasAnyRole(session.profile, SLIP_SENDERS)) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  const ids = (new URL(req.url).searchParams.get("ids") ?? "").split(",").filter((x) => /^[0-9a-f-]{36}$/.test(x)).slice(0, 100);
  if (!ids.length) return NextResponse.json({ error: "No slips" }, { status: 400 });
  const { supabase } = session;
  const { data } = await supabase.from("purchase_slips").select(SLIP_SELECT).in("id", ids).order("slip_date").order("rst");
  const slips = (data ?? []) as Slip[];
  if (!slips.length) return NextResponse.json({ error: "Slips not found" }, { status: 404 });
  const to = waPhone(slips[0]!.brokers?.phone);
  const links = await Promise.all(slips.map((x) => slipLink(x.share_token)));
  for (const x of slips) {
    await supabase.rpc("log_slip_send", {
      p_slip: x.id,
      p_channel: "whatsapp_manual",
      p_phone: to,
      p_status: "opened",
      p_detail: `WhatsApp opened with ${slips.length} slip${slips.length === 1 ? "" : "s"} for the broker`,
    });
  }
  return NextResponse.redirect(`https://wa.me/${to ?? ""}?text=${encodeURIComponent(brokerMessage(slips, links))}`, 302);
}
