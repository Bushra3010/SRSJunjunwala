/**
 * Loading details for a sales (outbound) QC entry.
 *
 * The same text is used by the phone preview, the WhatsApp share and anything
 * added later, so the message the mill group gets never depends on the screen
 * it was sent from. The shape matches public.dispatch_loading_details().
 */

export type LoadingLine = {
  variety: string | null;
  bags: number;
  bag_weight_kg: number;
  qty_kg: number;
  moisture_pct: number | null;
  broken_pct: number | null;
  kett_value: number | null;
  length_mm: number | null;
};

export type LoadingDetails = {
  qc_id: string;
  dispatch_no: string | null;
  rst: number;
  vehicle_no: string;
  vehicle_type: string | null;
  driver_name: string | null;
  driver_phone: string | null;
  border: string | null;
  location: string | null;
  loading_weight_kg: number | null;
  ticket_net_kg: number | null;
  party: string | null;
  broker: string | null;
  so_no: string | null;
  bags_total: number;
  lines: LoadingLine[];
};

const q = (kg: number | null | undefined) => (kg == null ? null : (Number(kg) / 100).toFixed(2));

/** "600 × 50 kg" — bags and the weight of one bag, which the mill group asks for. */
function bagsText(l: LoadingLine): string {
  const w = Number(l.bag_weight_kg);
  return `${l.bags} × ${Number.isInteger(w) ? w : w.toFixed(2)} kg`;
}

function readings(l: LoadingLine): string {
  const parts = [
    l.moisture_pct == null ? null : `moisture ${l.moisture_pct}%`,
    l.broken_pct == null ? null : `broken ${l.broken_pct}%`,
    l.kett_value == null ? null : `kett ${l.kett_value}`,
    l.length_mm == null ? null : `length ${l.length_mm} mm`,
  ].filter(Boolean);
  return parts.join(" · ");
}

/**
 * The message sent to the mill's WhatsApp group. Everything the client asked
 * for is here: vehicle number, party, broker, bags, weight per bag, location
 * and variety — plus the readings and the loading weight.
 */
export function loadingMessage(d: LoadingDetails): string {
  const head = [
    `*Loading details*${d.so_no ? ` · ${d.so_no}` : ""}`,
    `Vehicle: ${d.vehicle_no}${d.vehicle_type ? ` (${d.vehicle_type})` : ""}`,
    `RST ${d.rst}`,
    `Party: ${d.party ?? "—"}`,
    `Broker: ${d.broker ?? "—"}`,
    `Location: ${d.location ?? "—"}`,
  ];

  const body = d.lines.map((l) => {
    const r = readings(l);
    return [`${l.variety ?? "—"}: ${bagsText(l)} = ${q(l.qty_kg)} q`, r ? `  ${r}` : null].filter(Boolean).join("\n");
  });

  const tail = [
    d.lines.length > 1 ? `Total bags: ${d.bags_total}` : null,
    d.loading_weight_kg == null ? null : `Loading weight: ${q(d.loading_weight_kg)} q`,
    d.ticket_net_kg == null ? null : `Weighbridge net: ${q(d.ticket_net_kg)} q`,
    d.driver_name || d.driver_phone ? `Driver: ${[d.driver_name, d.driver_phone].filter(Boolean).join(" ")}` : null,
    d.border ? `Border: ${d.border}` : null,
  ].filter(Boolean);

  return [head.join("\n"), body.join("\n"), tail.join("\n")].filter(Boolean).join("\n\n");
}

/**
 * How far the loading weight is from the weighbridge net, as a % of the net.
 * null when either is missing. The tolerance itself is a calc setting
 * (dispatch_weight_tolerance_pct) so only the comparison lives here.
 */
export function loadingVariancePct(d: Pick<LoadingDetails, "loading_weight_kg" | "ticket_net_kg">): number | null {
  const loaded = d.loading_weight_kg == null ? null : Number(d.loading_weight_kg);
  const net = d.ticket_net_kg == null ? null : Number(d.ticket_net_kg);
  if (loaded == null || net == null || net === 0) return null;
  return Math.round(((loaded - net) / net) * 10000) / 100;
}
