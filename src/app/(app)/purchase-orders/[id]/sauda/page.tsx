import Link from "next/link";
import { notFound } from "next/navigation";
import { hasRole, requireModule } from "@/lib/auth";
import { MoveTruck, type PoChoice } from "@/components/move-truck";
import { ACCOUNT_EDITORS, ORDER_EDITORS, SAUDA_APPROVERS } from "@/lib/roles";
import { Card, Flash, PageHeader } from "@/components/ui";
import { date } from "@/lib/format";

const KIND: Record<string, string> = { pickup: "Pickup", trali: "Trali", trala: "Trala", truck: "Truck" };
const q = (kg: number) => (kg / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });

/**
 * One sauda (purchase order) in the client's sauda sheet format, with every vehicle that has
 * come against it and how much each took off the sauda.
 */
export default async function SaudaSheetPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string; notice?: string }> }) {
  const { supabase, profile } = await requireModule("purchase-orders");
  const { id } = await params;
  const sp = await searchParams;
  const { data: po } = await supabase
    .from("purchase_orders")
    .select("id, po_no, order_date, status, notes, parties(name), brokers(name), po_lines(id, line_no, variety_id, ordered_kg, rate_per_qtl, vehicle_type, vehicle_count, varieties(name))")
    .eq("id", id)
    .maybeSingle();
  if (!po) notFound();
  type L = { id: string; line_no: number; variety_id: string; ordered_kg: number; rate_per_qtl: number | null; vehicle_type: string | null; vehicle_count: number | null; varieties: { name: string } | null };
  const lines = ((po.po_lines ?? []) as unknown as L[]).sort((a, b) => a.line_no - b.line_no);
  const lineIds = lines.map((l) => l.id);
  const ordered = lines.reduce((s, l) => s + Number(l.ordered_kg), 0);
  const variety = [...new Set(lines.map((l) => l.varieties?.name ?? "Paddy"))].join(" / ");
  const booked = lines.filter((l) => l.vehicle_type && l.vehicle_count).map((l) => `${l.vehicle_count} ${KIND[l.vehicle_type!] ?? l.vehicle_type}`).join(" / ");
  const rates = [...new Set(lines.map((l) => l.rate_per_qtl).filter((r) => r != null))].join(" / ");

  // Every truck linked to this sauda at the weighbridge.
  type T = { id: string; rst: number; vehicle_no: string; vehicle_type: string | null; weighed_at: string; net_kg: number | null; status: string; po_line_id: string | null; po_line_ids: string[] | null };
  let trucks: T[] = [];
  if (lineIds.length) {
    const ids = lineIds.join(",");
    const { data } = await supabase
      .from("weighbridge_tickets")
      .select("id, rst, vehicle_no, vehicle_type, weighed_at, net_kg, status, po_line_id, po_line_ids")
      .or(`po_line_id.in.(${ids}),po_line_ids.ov.{${ids}}`)
      .neq("status", "duplicate")
      .order("weighed_at");
    trucks = (data ?? []) as T[];
  }

  // What each posted truck took off this sauda (kept when QC posts).
  const taken = new Map<string, number>();
  if (trucks.length) {
    const { data: qcs } = await supabase.from("qc_inbound").select("id, ticket_id, status").in("ticket_id", trucks.map((t) => t.id));
    const posted = (qcs ?? []).filter((x) => x.status === "posted");
    if (posted.length) {
      const { data: alloc } = await supabase.from("qc_inbound_po_alloc").select("qc_id, po_line_id, po_kg").in("qc_id", posted.map((x) => x.id)).in("po_line_id", lineIds);
      const ticketOf = new Map(posted.map((x) => [x.id, x.ticket_id as string]));
      for (const a of alloc ?? []) {
        const t = ticketOf.get(a.qc_id)!;
        taken.set(t, (taken.get(t) ?? 0) + Number(a.po_kg));
      }
    }
  }

  // A truck on the wrong PO: who may move it, and to which open POs. Once posted it changes the slip, so accounts only.
  const canMove = hasRole(profile, SAUDA_APPROVERS);
  const canMovePosted = hasRole(profile, ACCOUNT_EDITORS);
  const { data: open } = canMove && trucks.length ? await supabase.rpc("weighbridge_open_saudas", { p_direction: "inbound" }) : { data: [] };
  const choices = (open ?? []) as PoChoice[];
  const move = (t: T) => {
    if (!canMove || ["cancelled", "exception"].includes(t.status) || (t.status === "posted" && !canMovePosted)) return null;
    if ((t.po_line_ids?.length ?? 0) > 1) return <span className="text-[11px] text-muted">{t.status === "posted" ? "Change on its slip" : "Change in Assign sauda"}</span>;
    const line = lines.find((l) => l.id === t.po_line_id);
    if (!line) return null;
    return <MoveTruck poId={id} ticketId={t.id} rst={t.rst} fromLine={line.id} posted={t.status === "posted"} choices={choices.filter((c) => c.variety_id === line.variety_id && c.line_id !== line.id)} />;
  };
  const takenTotal = [...taken.values()].reduce((s, v) => s + v, 0);

  const th = "border border-slate-400 px-2 py-1 text-center font-bold";
  const td = "border border-slate-300 px-2 py-1 text-center";

  return (
    <>
      <PageHeader
        title={`Sauda ${po.po_no}`}
        crumbs={[{ label: "Purchase Orders", href: "/purchase-orders" }, { label: po.po_no }]}
        actions={
          <span className="flex gap-2">
            {po.status === "open" && hasRole(profile, ORDER_EDITORS) && (
              <Link href={`/purchase-orders/${po.id}/edit`} className="btn-primary">
                Edit PO
              </Link>
            )}
            <Link href={`/purchase-orders?id=${po.id}`} className="btn-secondary">
              Open PO
            </Link>
          </span>
        }
      />
      <Flash error={sp.error} notice={sp.notice} />
      <Card className="max-w-5xl">
        <div className="space-y-6 overflow-x-auto p-4">
          <table className="w-full min-w-[720px] border-collapse text-[13px] text-ink">
            <thead>
              <tr>
                <th colSpan={7} className="border border-slate-400 py-2 text-center font-serif text-xl font-bold tracking-wide uppercase">
                  Sauda – {variety}
                </th>
              </tr>
              <tr>
                <th colSpan={4} className={th}>SRSO · {po.po_no}</th>
                <th colSpan={3} className={th}>{date(po.order_date)}</th>
              </tr>
              <tr className="bg-slate-50">
                <th className={th}>BROKER</th>
                <th className={th}>QTL</th>
                <th className={th}>RATE</th>
                <th className={th}>PARTY</th>
                <th className={th}>VEHICLES</th>
                <th className={th}>REMARK</th>
                <th className={th}>STATUS</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className={`${td} font-semibold uppercase`}>{(po.brokers as unknown as { name: string } | null)?.name ?? "—"}</td>
                <td className={`${td} tabular-nums`}>{q(ordered)}</td>
                <td className={`${td} tabular-nums`}>{rates || "—"}</td>
                <td className={`${td} uppercase`}>{(po.parties as unknown as { name: string } | null)?.name ?? "—"}</td>
                <td className={td}>
                  {booked ? `${booked} booked` : "By weight"}
                  <span className="block font-semibold text-[#1f6b32]">{trucks.length} came</span>
                </td>
                <td className={`${td} whitespace-pre-line text-left`}>{po.notes ?? ""}</td>
                <td className={`${td} capitalize`}>{po.status}</td>
              </tr>
            </tbody>
          </table>

          <table className="w-full min-w-[720px] border-collapse text-[13px] text-ink">
            <thead>
              <tr>
                <th colSpan={canMove ? 8 : 7} className="border border-slate-400 py-1.5 text-center text-sm font-bold uppercase">Vehicles taken off this sauda</th>
              </tr>
              <tr className="bg-slate-50">
                <th className={th}>S.NO.</th>
                <th className={th}>DATE</th>
                <th className={th}>RST</th>
                <th className={th}>VEHICLE NO.</th>
                <th className={th}>TYPE</th>
                <th className={th}>QTL</th>
                <th className={th}>STATUS</th>
                {canMove && <th className={th}>EDIT</th>}
              </tr>
            </thead>
            <tbody>
              {trucks.length === 0 && (
                <tr>
                  <td colSpan={canMove ? 8 : 7} className={`${td} text-muted`}>No vehicle has come against this sauda yet.</td>
                </tr>
              )}
              {trucks.map((t, i) => {
                const kg = taken.get(t.id);
                const shared = (t.po_line_ids?.length ?? 0) > 1;
                return (
                  <tr key={t.id}>
                    <td className={td}>{i + 1}</td>
                    <td className={td}>{date(t.weighed_at)}</td>
                    <td className={`${td} tabular-nums`}>{t.rst}</td>
                    <td className={`${td} font-semibold`}>{t.vehicle_no}</td>
                    <td className={td}>{t.vehicle_type ?? "—"}</td>
                    <td className={`${td} tabular-nums`}>
                      {kg != null ? q(kg) : t.net_kg != null ? <span className="text-muted">{q(Number(t.net_kg))} (not posted)</span> : <span className="text-muted">weighing</span>}
                      {shared && <span className="block text-[11px] text-muted">truck split over saudas</span>}
                    </td>
                    <td className={td}>{kg != null ? "Taken off" : t.status.replaceAll("_", " ")}</td>
                    {canMove && <td className={td}>{move(t)}</td>}
                  </tr>
                );
              })}
              <tr>
                <td colSpan={5} className={`${th} text-left`}>TOTAL TAKEN OFF</td>
                <td className={`${th} underline tabular-nums`}>{q(takenTotal)}</td>
                <td className={th} colSpan={canMove ? 2 : 1} />
              </tr>
              <tr>
                <td colSpan={5} className={`${th} text-left`}>BALANCE (of {q(ordered)} q)</td>
                <td className={`${th} tabular-nums ${ordered - takenTotal < 0 ? "text-red-700" : ""}`}>{q(ordered - takenTotal)}</td>
                <td className={th} colSpan={canMove ? 2 : 1} />
              </tr>
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}
