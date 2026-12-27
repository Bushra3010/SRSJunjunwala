import Link from "next/link";
import { redirect } from "next/navigation";
import { Truck } from "lucide-react";
import { Badge, Card, Empty, Field, Flash, PageHeader } from "@/components/ui";
import { hasRole, requireModule } from "@/lib/auth";
import { SAUDA_APPROVERS, TICKET_CAPTURERS } from "@/lib/roles";
import { SaudaApprovalButtons } from "@/components/sauda-approval-buttons";
import { dateTime, wt } from "@/lib/format";
import { assignSauda } from "../actions";
import { AssignForm, type SaudaLine } from "./assign-form";

export const dynamic = "force-dynamic";
export const metadata = { title: "Assign sauda · Weighbridge" };

type Row = {
  id: string;
  pid: string;
  rst: number;
  vehicle_no: string;
  vehicle_type: string | null;
  gross_kg: number | null;
  tare_kg: number | null;
  weighed_at: string;
  status: string;
  direction: "inbound" | "outbound";
  so_line_id: string | null;
  /** Both missing until the approval step is in the database. */
  sauda_approved_at?: string | null;
  sauda_return_note?: string | null;
  broker_id: string | null;
  po_line_id: string | null;
  po_line_ids: string[] | null;
  capture_method: string;
  parties: { name: string } | null;
  brokers: { name: string } | null;
  weighbridge_devices: { name: string } | null;
};

/**
 * Weighbridge operator screen. Every truck the machine (or the capture form) brings in is
 * listed here; the operator picks the RST, the broker and the variety, then the PO, and submits.
 * QC does not wait for it.
 */
export default async function AssignSaudaPage({ searchParams }: { searchParams: Promise<{ t?: string; error?: string; notice?: string; all?: string }> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("weighbridge");
  if (!hasRole(profile, TICKET_CAPTURERS)) redirect("/weighbridge");

  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const [{ data: trucks }, { data: saudas }, { data: soSaudas }, { data: brokers }, { data: varieties }, { data: parties }, { data: allowance }, { data: approval }] = await Promise.all([
    supabase
      .from("weighbridge_tickets")
      .select("*, parties(name), brokers(name), weighbridge_devices(name)")
      .in("status", ["awaiting_qc", "qc_in_progress", "submitted"])
      .gte("weighed_at", since)
      .order("weighed_at", { ascending: false })
      .limit(150),
    supabase.rpc("weighbridge_open_saudas", { p_direction: "inbound" }),
    supabase.rpc("weighbridge_open_saudas", { p_direction: "outbound" }),
    supabase.from("brokers").select("id, name").eq("active", true).order("name"),
    supabase.from("varieties").select("id, name").eq("active", true).order("name"),
    supabase.from("parties").select("name").eq("active", true).in("kind", ["supplier", "both"]).order("name"),
    supabase.from("calc_settings").select("value").eq("key", "po_over_allowance_kg").maybeSingle(),
    supabase.from("calc_settings").select("value").eq("key", "sauda_needs_approval").maybeSingle(),
  ]);
  const rows = (trucks ?? []) as unknown as Row[];
  const lines = (saudas ?? []) as SaudaLine[];
  const soLines = (soSaudas ?? []) as SaudaLine[];
  // Purchase trucks wait for a PO, sales trucks for an SO.
  const hasSauda = (r: Row) => !!(r.po_line_id || r.so_line_id);
  const waiting = rows.filter((r) => !hasSauda(r));
  // A sauda assigned here goes to the accountant.
  const approvalOn = Number(approval?.value ?? 0) === 1;
  const unapproved = (r: Row) => approvalOn && hasSauda(r) && !r.sauda_approved_at;
  const awaitingApproval = rows.filter(unapproved);
  const canApprove = hasRole(profile, SAUDA_APPROVERS);
  const canChangeApproved = hasRole(profile, ["admin", "management"]);
  const list = sp.all ? rows : [...waiting, ...awaitingApproval];
  const sel = rows.find((r) => r.id === sp.t) ?? (sp.t ? undefined : waiting[0]);
  // A truck already on a sauda that has since closed keeps it, but its line is no longer listed.
  const current = sel?.po_line_id ? lines.find((l) => l.line_id === sel.po_line_id) : undefined;
  const currentIds = (sel?.po_line_ids ?? (sel?.po_line_id ? [sel.po_line_id] : [])).filter((id) => lines.some((l) => l.line_id === id));
  // A used-up PO (no vehicles or no quintals left) is not offered, unless this truck is already on it.
  const usedUp = (l: SaudaLine) => (l.vehicle_type ? Number(l.vehicles_left ?? 0) <= 0 : Number(l.remaining_kg ?? 0) <= 0);
  const offered = lines.filter((l) => !usedUp(l) || currentIds.includes(l.line_id));
  const currentSo = sel?.so_line_id ? soLines.find((l) => l.line_id === sel.so_line_id) : undefined;
  const offeredSo = soLines.filter((l) => Number(l.remaining_kg ?? 0) > 0 || l.line_id === sel?.so_line_id);
  const isSale = sel?.direction === "outbound";

  return (
    <>
      <PageHeader
        title="Assign sauda"
        description="Every truck the weighbridge sends in appears here. Pick the RST, say whether it is a purchase (PO) or a sale (SO), pick the sauda and submit. The accountant approves it."
        crumbs={[{ label: "Weighbridge", href: "/weighbridge" }]}
      />
      <Flash error={sp.error} notice={sp.notice} />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,360px)_1fr]">
        <Card
          title={
            <span className="flex items-center gap-2">
              1. Select the RST {waiting.length > 0 && <Badge tone="amber">{waiting.length} waiting</Badge>}
            </span>
          }
          actions={
            <Link href={sp.all ? "/weighbridge/assign" : "/weighbridge/assign?all=1"} className="text-[12px] font-semibold text-accent underline">
              {sp.all ? "Only waiting" : "Show all"}
            </Link>
          }
        >
          {list.length === 0 ? (
            <Empty>{sp.all ? "No trucks in the last 30 days." : "No truck is waiting for a sauda."}</Empty>
          ) : (
            <ul className="max-h-[70vh] divide-y divide-line overflow-y-auto">
              {list.map((r) => (
                <li key={r.id}>
                  <Link
                    href={`/weighbridge/assign?t=${r.id}${sp.all ? "&all=1" : ""}`}
                    aria-current={sel?.id === r.id ? "true" : undefined}
                    className={`flex items-center gap-3 px-4 py-3 hover:bg-canvas ${sel?.id === r.id ? "bg-[#f1faf4]" : ""}`}
                  >
                    <Truck className="size-5 shrink-0 text-muted" />
                    <span className="min-w-0 flex-1">
                      <span className="block font-bold text-ink">
                        RST {r.rst} <span className="font-semibold text-muted">· {r.vehicle_no}</span>
                      </span>
                      <span className="block text-[12px] text-muted">
                        {wt(r.gross_kg ?? r.tare_kg)} · {dateTime(r.weighed_at)}
                      </span>
                    </span>
                    {unapproved(r) ? (
                      <Badge tone="slate">For approval</Badge>
                    ) : r.sauda_return_note && !hasSauda(r) ? (
                      <Badge tone="red">Sent back</Badge>
                    ) : r.so_line_id ? (
                      <Badge tone="green">SO set</Badge>
                    ) : r.po_line_id ? (
                      <Badge tone="green">PO set</Badge>
                    ) : (
                      <Badge tone="amber">Waiting</Badge>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>

        {sel ? (
          <Card tone="#c08a24" title={`RST ${sel.rst} · ${sel.vehicle_no}`}>
            <div className="space-y-5 p-4">
              <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <Field label={isSale ? "Loaded (gross)" : "Gross"}>{wt(sel.gross_kg)}</Field>
                <Field label={isSale ? "Empty (tare)" : "Tare"}>{wt(sel.tare_kg)}</Field>
                <Field label="Weighed">{dateTime(sel.weighed_at)}</Field>
                <Field label="From">{sel.weighbridge_devices?.name ?? (sel.capture_method === "manual" ? "Typed in" : "Weighbridge")}</Field>
                {hasSauda(sel) && (
                  <>
                    <Field label={isSale ? "Customer" : "Party"}>{sel.parties?.name ?? "Not known yet"}</Field>
                    <Field label="Broker">{sel.brokers?.name ?? "No broker"}</Field>
                  </>
                )}
              </dl>
              {sel.status !== "awaiting_qc" && (
                <p className="rounded-lg bg-canvas p-3 text-[13px] text-muted">
                  QC has already started on this truck. Changing the sauda here updates the QC entry too, until it is posted.
                </p>
              )}
              {sel.sauda_return_note && !hasSauda(sel) && (
                <p className="rounded-lg border border-red-200 bg-red-50 p-3 text-[13px] text-red-800">
                  <b>Sent back by accounts:</b> {sel.sauda_return_note}
                </p>
              )}
              {unapproved(sel) && (
                <div className="space-y-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-[13px] text-amber-900">
                  <p>
                    <b>Waiting for the accountant&apos;s approval.</b> The sauda can still be changed below.
                  </p>
                  {canApprove && <SaudaApprovalButtons key={sel.id} ticketId={sel.id} lineId={(sel.po_line_id ?? sel.so_line_id)!} rst={sel.rst} direction={sel.direction} poLines={lines} soLines={soLines} back="/weighbridge/assign" />}
                </div>
              )}
              {approvalOn && hasSauda(sel) && !!sel.sauda_approved_at && !canChangeApproved ? (
                <p className="rounded-lg bg-canvas p-3 text-[13px] text-muted">This sauda is approved. Only the accountant can change it (Accounts → Sauda approval).</p>
              ) : (
              <AssignForm
                key={sel.id}
                ticketId={sel.id}
                rst={sel.rst}
                brokers={brokers ?? []}
                varieties={varieties ?? []}
                lines={offered}
                soLines={offeredSo}
                parties={(parties ?? []).map((p) => p.name)}
                grossKg={sel.gross_kg ?? sel.tare_kg}
                allowanceKg={Number(allowance?.value ?? 1000)}
                initial={{
                  kind: isSale ? "so" : "po",
                  so_line_id: currentSo?.line_id ?? "",
                  broker_id: isSale ? "" : (sel.broker_id ?? ""),
                  variety_id: (isSale ? currentSo?.variety_id : current?.variety_id) ?? "",
                  po_line_ids: current ? currentIds : [],
                  party: current && sel.parties?.name !== current.party ? (sel.parties?.name ?? "") : "",
                }}
                action={assignSauda}
              />
              )}
            </div>
          </Card>
        ) : (
          <Card title="Truck">
            <Empty>{sp.t ? "This truck is no longer waiting (posted or cancelled)." : "Select an RST on the left."}</Empty>
          </Card>
        )}
      </div>
    </>
  );
}
