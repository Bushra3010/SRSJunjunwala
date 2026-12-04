import Link from "next/link";
import { redirect } from "next/navigation";
import { Truck } from "lucide-react";
import { Badge, Card, Empty, Field, Flash, PageHeader } from "@/components/ui";
import { hasRole, requireModule } from "@/lib/auth";
import { TICKET_CAPTURERS } from "@/lib/roles";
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
 * QC follows.
 */
export default async function AssignSaudaPage({ searchParams }: { searchParams: Promise<{ t?: string; error?: string; notice?: string; all?: string }> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("weighbridge");
  if (!hasRole(profile, TICKET_CAPTURERS)) redirect("/weighbridge");

  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const [{ data: trucks }, { data: saudas }, { data: brokers }, { data: varieties }, { data: parties }, { data: allowance }] = await Promise.all([
    supabase
      .from("weighbridge_tickets")
      .select("id, pid, rst, vehicle_no, vehicle_type, gross_kg, tare_kg, weighed_at, status, broker_id, po_line_id, po_line_ids, capture_method, parties(name), brokers(name), weighbridge_devices(name)")
      .eq("direction", "inbound")
      .in("status", ["awaiting_qc", "qc_in_progress", "submitted"])
      .gte("weighed_at", since)
      .order("weighed_at", { ascending: false })
      .limit(150),
    supabase.rpc("weighbridge_open_saudas", { p_direction: "inbound" }),
    supabase.from("brokers").select("id, name").eq("active", true).order("name"),
    supabase.from("varieties").select("id, name").eq("active", true).order("name"),
    supabase.from("parties").select("name").eq("active", true).in("kind", ["supplier", "both"]).order("name"),
    supabase.from("calc_settings").select("value").eq("key", "po_over_allowance_kg").maybeSingle(),
  ]);
  const rows = (trucks ?? []) as unknown as Row[];
  const lines = (saudas ?? []) as SaudaLine[];
  const waiting = rows.filter((r) => !r.po_line_id);
  const list = sp.all ? rows : waiting;
  const sel = rows.find((r) => r.id === sp.t) ?? (sp.t ? undefined : waiting[0]);
  // A truck already on a sauda that has since closed keeps it, but its line is no longer listed.
  const current = sel?.po_line_id ? lines.find((l) => l.line_id === sel.po_line_id) : undefined;
  const currentIds = (sel?.po_line_ids ?? (sel?.po_line_id ? [sel.po_line_id] : [])).filter((id) => lines.some((l) => l.line_id === id));
  // A used-up PO (no vehicles or no quintals left) is not offered, unless this truck is already on it.
  const usedUp = (l: SaudaLine) => (l.vehicle_type ? Number(l.vehicles_left ?? 0) <= 0 : Number(l.remaining_kg ?? 0) <= 0);
  const offered = lines.filter((l) => !usedUp(l) || currentIds.includes(l.line_id));

  return (
    <>
      <PageHeader
        title="Assign sauda"
        description="Every truck the weighbridge sends in appears here. Pick the RST, the broker and the variety, then the PO, and submit. QC follows."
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
            <Empty>{sp.all ? "No purchase trucks in the last 30 days." : "No truck is waiting for a sauda."}</Empty>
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
                    {r.po_line_id ? <Badge tone="green">Sauda set</Badge> : <Badge tone="amber">Waiting</Badge>}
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
                <Field label="Gross">{wt(sel.gross_kg)}</Field>
                <Field label="Tare">{wt(sel.tare_kg)}</Field>
                <Field label="Weighed">{dateTime(sel.weighed_at)}</Field>
                <Field label="From">{sel.weighbridge_devices?.name ?? (sel.capture_method === "manual" ? "Typed in" : "Weighbridge")}</Field>
                {sel.po_line_id && (
                  <>
                    <Field label="Party">{sel.parties?.name ?? "Not known yet"}</Field>
                    <Field label="Broker">{sel.brokers?.name ?? "No broker"}</Field>
                  </>
                )}
              </dl>
              {sel.status !== "awaiting_qc" && (
                <p className="rounded-lg bg-canvas p-3 text-[13px] text-muted">
                  QC has already started on this truck. Changing the sauda here updates the QC entry too, until it is posted.
                </p>
              )}
              <AssignForm
                key={sel.id}
                ticketId={sel.id}
                rst={sel.rst}
                brokers={brokers ?? []}
                varieties={varieties ?? []}
                lines={offered}
                parties={(parties ?? []).map((p) => p.name)}
                grossKg={sel.gross_kg}
                allowanceKg={Number(allowance?.value ?? 1000)}
                initial={{
                  broker_id: sel.broker_id ?? "",
                  variety_id: current?.variety_id ?? "",
                  po_line_ids: current ? currentIds : [],
                  party: current && !current.party ? (sel.parties?.name ?? "") : "",
                }}
                action={assignSauda}
              />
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
