import Link from "next/link";
import { redirect } from "next/navigation";
import { Printer } from "lucide-react";
import { requireModule, hasRole } from "@/lib/auth";
import { TicketParty, type TicketSauda } from "@/components/ticket-party";
import { TICKET_CAPTURERS } from "@/lib/roles";
import { Badge, Card, Empty, Flash, PageHeader } from "@/components/ui";
import { WeightInput } from "@/components/weight-input";
import { NetPreview } from "@/components/net-preview";
import { RecallTicket, type PendingTicket } from "@/components/recall-ticket";
import { dateTime } from "@/lib/format";
import { WeighHero } from "@/components/weigh-hero";
import { ManualUnlock } from "@/components/manual-unlock";
import { VehicleCharges } from "@/components/vehicle-charges";
import { captureTicket, verifyAdminPassword } from "../actions";

export default async function CaptureTicketPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { supabase, profile } = await requireModule("weighbridge");
  if (!hasRole(profile, TICKET_CAPTURERS)) redirect("/weighbridge");
  const { error } = await searchParams;
  // Weights come from the weighbridge; typing one needs an administrator's password (ManualUnlock).
  const locked = true;

  // Open saudas come through weighbridge_open_saudas(): the operator cannot read the orders
  // themselves (they carry rates), only what he needs to pick one.
  const [pos, sos, parties, brokers, waiting, lastRst, recentRes] = await Promise.all([
    supabase.rpc("weighbridge_open_saudas", { p_direction: "inbound" }),
    supabase.rpc("weighbridge_open_saudas", { p_direction: "outbound" }),
    supabase.from("parties").select("id, name, kind").eq("active", true).order("name"),
    supabase.from("brokers").select("id, name").eq("active", true).order("name"),
    // Trucks weighed once: F3 recalls one for its second weight.
    supabase
      .from("weighbridge_tickets")
      .select("id, rst, vehicle_no, gross_kg, tare_kg, weighed_at")
      .or("gross_kg.is.null,tare_kg.is.null")
      .not("status", "in", "(cancelled,duplicate)")
      .order("weighed_at", { ascending: false })
      .limit(100),
    // The RST runs on from the last ticket of the open cycle.
    supabase
      .from("weighbridge_tickets")
      .select("rst, rst_cycles!inner(ends_on)")
      .is("rst_cycles.ends_on", null)
      .order("rst", { ascending: false })
      .limit(1),
    supabase
      .from("weighbridge_tickets")
      .select("id, rst, vehicle_no, direction, gross_kg, tare_kg, net_kg, weighed_at, status, po_line_id, so_line_id, parties(name)")
      .order("weighed_at", { ascending: false })
      .limit(8),
  ]);
  type Recent = {
    id: string;
    rst: number;
    vehicle_no: string;
    gross_kg: number | null;
    tare_kg: number | null;
    net_kg: number | null;
    weighed_at: string;
    status: string;
    po_line_id: string | null;
    so_line_id: string | null;
    parties: { name: string } | null;
  };
  const recent = (recentRes.data ?? []) as unknown as Recent[];
  const kgs = (v: number | null) => (v === null ? "—" : Math.round(Number(v)).toLocaleString("en-IN"));
  const nextRst = lastRst.data?.[0]?.rst ? Number(lastRst.data[0].rst) + 1 : undefined;
  const pending: PendingTicket[] = ((waiting.data ?? []) as { id: string; rst: number; vehicle_no: string; gross_kg: number | null; tare_kg: number | null; weighed_at: string }[]).map(
    (t) => ({
      id: t.id,
      rst: t.rst,
      vehicle_no: t.vehicle_no,
      first: t.gross_kg !== null ? "Gross" : "Tare",
      kg: Number(t.gross_kg ?? t.tare_kg ?? 0),
      at: dateTime(t.weighed_at),
    }),
  );
  type Sauda = { line_id: string; order_no: string; party_id: string | null; party: string | null; broker_id: string | null; broker: string | null; variety: string };
  const toSauda = (r: Sauda): TicketSauda => ({
    line_id: r.line_id,
    label: `${r.order_no} · ${r.party ?? "party not known"} · ${r.variety}${r.broker ? ` · ${r.broker}` : ""}`,
    party_id: r.party_id,
    party: r.party,
    broker_id: r.broker_id,
    broker: r.broker,
  });
  const purchaseSaudas = ((pos.data ?? []) as Sauda[]).map(toSauda);
  const salesSaudas = ((sos.data ?? []) as Sauda[]).map(toSauda);
  const all = (parties.data ?? []) as { id: string; name: string; kind: string }[];
  const suppliers = all.filter((p) => p.kind === "supplier" || p.kind === "both");
  const customers = all.filter((p) => p.kind === "customer" || p.kind === "both");

  return (
    <>
      <PageHeader title="New weighing" crumbs={[{ label: "Weighbridge", href: "/weighbridge" }]} />
      <Flash error={error} />
      <WeighHero
        targets={[
          { id: "gross_kg", label: "gross", key: "F1" },
          { id: "tare_kg", label: "tare", key: "F2" },
        ]}
      />
      <form action={captureTicket}>
        <div className="mb-5">
          <RecallTicket tickets={pending} />
        </div>
        <div className="grid items-start gap-5 xl:grid-cols-[1.3fr_1fr]">
          <Card title="Vehicle and order">
            <div className="space-y-4 p-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="rst">RST number{nextRst ? "" : " *"}</label>
                  {nextRst ? (
                    <input id="rst" name="rst" type="number" className="input bg-slate-100 font-semibold" value={nextRst} readOnly title="Given by the system: the next number of the open RST cycle." />
                  ) : (
                    <>
                      <input id="rst" name="rst" type="number" min="1" step="1" inputMode="numeric" className="input" required autoFocus />
                      <p className="mt-1 text-xs text-slate-500">First ticket of this RST cycle: enter the starting number. After this it runs on by itself.</p>
                    </>
                  )}
                </div>
                <div>
                  <label className="label" htmlFor="vehicle_no">Vehicle number *</label>
                  <input id="vehicle_no" name="vehicle_no" className="input font-semibold uppercase" placeholder="UP 32 NX 2425" required autoFocus={!!nextRst} />
                </div>
              </div>
              <TicketParty purchaseSaudas={purchaseSaudas} salesSaudas={salesSaudas} parties={suppliers} customers={customers} brokers={brokers.data ?? []} />
              <div className="grid gap-4 sm:grid-cols-2">
                <VehicleCharges />
                <div>
                  <label className="label" htmlFor="material">Material / item</label>
                  <input id="material" name="material" className="input" list="materials" placeholder="Paddy, rice, bran…" />
                  <datalist id="materials">
                    {["Paddy", "Hybrid Paddy", "Rice", "Bran"].map((v) => (
                      <option key={v} value={v} />
                    ))}
                  </datalist>
                </div>
              </div>
              <details>
                <summary className="cursor-pointer text-[13px] font-semibold text-accent">More details</summary>
                <div className="mt-3 grid gap-4 sm:grid-cols-2">
                  <div>
                    <label className="label" htmlFor="weighed_at">Weighed at (empty = now)</label>
                    <input id="weighed_at" name="weighed_at" type="datetime-local" className="input" />
                  </div>
                  <div>
                    <label className="label" htmlFor="ticket_ref">Original ticket reference</label>
                    <input id="ticket_ref" name="ticket_ref" className="input" placeholder="As printed on the slip" />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="label" htmlFor="source_payload">Remarks</label>
                    <textarea id="source_payload" name="source_payload" rows={2} className="input" />
                  </div>
                </div>
              </details>
            </div>
          </Card>

          <Card tone="#c08a24" title="Weights">
            <div className="space-y-4 p-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <WeightInput id="gross_kg" name="gross_kg" label="Gross weight" locked={locked} />
                <WeightInput id="tare_kg" name="tare_kg" label="Tare weight" locked={locked} />
              </div>
              <NetPreview />
              <p className="text-[13px] text-slate-500">One weight is enough to save. Bring the truck back with F3 for its second weight.</p>
              <ManualUnlock verify={verifyAdminPassword} defaultEmail={hasRole(profile, ["admin"]) ? (profile.email ?? "") : ""} />
              <div className="grid gap-2 sm:grid-cols-2">
                <button className="btn-secondary min-h-12 justify-center text-[15px]">Save</button>
                <button name="after" value="print" className="btn-primary min-h-12 justify-center text-[15px]">
                  <Printer className="size-5" /> Save + print slip
                </button>
              </div>
            </div>
          </Card>
        </div>
      </form>

      <Card
        className="mt-5"
        title="Recent weighings"
        actions={
          <Link href="/weighbridge" className="text-[13px] font-semibold text-accent underline">
            View all
          </Link>
        }
      >
        {recent.length === 0 ? (
          <Empty>No truck has been weighed yet.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>RST</th>
                  <th>Date and time</th>
                  <th>Vehicle</th>
                  <th>Party</th>
                  <th className="num">Gross (kg)</th>
                  <th className="num">Tare (kg)</th>
                  <th className="num">Net (kg)</th>
                  <th>PO / SO</th>
                  <th>Slip</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((t) => (
                  <tr key={t.id}>
                    <td className="font-semibold">
                      <Link href={`/weighbridge?id=${t.id}`} className="hover:underline">
                        {t.rst}
                      </Link>
                    </td>
                    <td className="text-xs whitespace-nowrap">{dateTime(t.weighed_at)}</td>
                    <td className="font-semibold whitespace-nowrap">{t.vehicle_no}</td>
                    <td>{t.parties?.name ?? "—"}</td>
                    <td className="num">{kgs(t.gross_kg)}</td>
                    <td className="num">{kgs(t.tare_kg)}</td>
                    <td className="num font-semibold">{t.net_kg === null && !["cancelled", "duplicate"].includes(t.status) ? <Badge tone="amber">2nd weight pending</Badge> : kgs(t.net_kg)}</td>
                    <td>{t.po_line_id ? "PO set" : t.so_line_id ? "SO set" : t.status === "awaiting_qc" ? <Badge tone="amber">Not assigned</Badge> : "—"}</td>
                    <td>
                      <Link href={`/weighbridge/slip/${t.id}?print=1`} prefetch={false} className="btn-secondary py-1 text-xs whitespace-nowrap" aria-label={`Print slip of RST ${t.rst} again`}>
                        <Printer className="size-3.5" /> Print again
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
