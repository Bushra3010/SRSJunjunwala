import Link from "next/link";
import { redirect } from "next/navigation";
import { requireModule, hasRole } from "@/lib/auth";
import { TicketParty, type TicketSauda } from "@/components/ticket-party";
import { TICKET_CAPTURERS } from "@/lib/roles";
import { Card, Flash, Note, PageHeader } from "@/components/ui";
import { WeightInput } from "@/components/weight-input";
import { LiveWeight } from "@/components/live-weight";
import { RecallTicket, type PendingTicket } from "@/components/recall-ticket";
import { dateTime } from "@/lib/format";
import { ScaleReader } from "@/components/scale-reader";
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
  const [pos, sos, parties, brokers, waiting, lastRst] = await Promise.all([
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
  ]);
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
    broker_id: r.broker_id,
  });
  const purchaseSaudas = ((pos.data ?? []) as Sauda[]).map(toSauda);
  const salesSaudas = ((sos.data ?? []) as Sauda[]).map(toSauda);
  const all = (parties.data ?? []) as { id: string; name: string; kind: string }[];
  const suppliers = all.filter((p) => p.kind === "supplier" || p.kind === "both");
  const customers = all.filter((p) => p.kind === "customer" || p.kind === "both");

  return (
    <>
      <PageHeader title="Capture ticket" description="Connect the weighbridge to take the weight straight from the machine, then press F1 for gross or F2 for tare. The RST number is given automatically. Typing a weight needs the administrator's password. The sauda, party and broker are recorded here and carried into QC." />
      <Flash error={error} />
      <Card className="max-w-2xl">
        <form action={captureTicket} className="grid gap-4 p-5 sm:grid-cols-2">
          <RecallTicket tickets={pending} />
          <div>
            <label className="label" htmlFor="rst">RST number{nextRst ? " · automatic" : " *"}</label>
            {nextRst ? (
              <>
                <input id="rst" name="rst" type="number" className="input bg-slate-100 font-semibold" value={nextRst} readOnly title="Given by the system: the next number of the open RST cycle." />
                <p className="mt-1 text-xs text-slate-500">Given automatically. It cannot be changed.</p>
              </>
            ) : (
              <>
                <input id="rst" name="rst" type="number" min="1" step="1" inputMode="numeric" className="input" required autoFocus />
                <p className="mt-1 text-xs text-slate-500">First ticket of this RST cycle: enter the starting number. After this it runs on by itself.</p>
              </>
            )}
          </div>
          <div>
            <label className="label" htmlFor="vehicle_no">Vehicle number *</label>
            <input id="vehicle_no" name="vehicle_no" className="input uppercase" placeholder="KA 51 AB 7831" required autoFocus={!!nextRst} />
          </div>
          <TicketParty
            purchaseSaudas={purchaseSaudas}
            salesSaudas={salesSaudas}
            parties={suppliers}
            customers={customers}
            brokers={brokers.data ?? []}
          />
          <div>
            <label className="label" htmlFor="weighed_at">Weighed at</label>
            <input id="weighed_at" name="weighed_at" type="datetime-local" className="input" />
            <p className="mt-1 text-xs text-slate-500">Leave empty for now.</p>
          </div>
          <ScaleReader
            targets={[
              { id: "gross_kg", label: "gross", key: "F1" },
              { id: "tare_kg", label: "tare", key: "F2" },
            ]}
          />
          <LiveWeight />
          <WeightInput id="gross_kg" name="gross_kg" label="Gross weight" locked={locked} />
          <WeightInput id="tare_kg" name="tare_kg" label="Tare weight" locked={locked} />
          <ManualUnlock verify={verifyAdminPassword} defaultEmail={hasRole(profile, ["admin"]) ? (profile.email ?? "") : ""} />
          <div className="sm:col-span-2">
            <Note>
              Inbound trucks are usually weighed gross first; outbound trucks tare first. Enter what is on the slip — the second weight
              can be added from the ticket later.
            </Note>
          </div>
          <div>
            <label className="label" htmlFor="ticket_ref">Original ticket reference</label>
            <input id="ticket_ref" name="ticket_ref" className="input" placeholder="As printed on the slip" />
          </div>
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
          <div className="sm:col-span-2">
            <label className="label" htmlFor="source_payload">SMS text / remarks</label>
            <textarea id="source_payload" name="source_payload" rows={2} className="input" placeholder="Paste the weighbridge SMS if available" />
          </div>
          <div className="flex gap-2 sm:col-span-2">
            <button className="btn-primary">Save ticket</button>
            <Link href="/weighbridge" className="btn-secondary">
              Cancel
            </Link>
          </div>
        </form>
      </Card>
    </>
  );
}
