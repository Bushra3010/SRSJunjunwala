import Link from "next/link";
import { redirect } from "next/navigation";
import { requireModule, hasRole } from "@/lib/auth";
import { TicketParty, type TicketSauda } from "@/components/ticket-party";
import { TICKET_CAPTURERS } from "@/lib/roles";
import { Card, Flash, Note, PageHeader } from "@/components/ui";
import { WeightInput } from "@/components/weight-input";
import { LiveWeight } from "@/components/live-weight";
import { captureTicket } from "../actions";

export default async function CaptureTicketPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { supabase, profile } = await requireModule("weighbridge");
  if (!hasRole(profile, TICKET_CAPTURERS)) redirect("/weighbridge");
  const { error } = await searchParams;

  // Open saudas come through weighbridge_open_saudas(): the operator cannot read the orders
  // themselves (they carry rates), only what he needs to pick one.
  const [pos, sos, parties, brokers] = await Promise.all([
    supabase.rpc("weighbridge_open_saudas", { p_direction: "inbound" }),
    supabase.rpc("weighbridge_open_saudas", { p_direction: "outbound" }),
    supabase.from("parties").select("id, name, kind").eq("active", true).order("name"),
    supabase.from("brokers").select("id, name").eq("active", true).order("name"),
  ]);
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
      <PageHeader title="Capture ticket" description="Enter the weighbridge slip as printed, in quintals. The sauda, party and broker are recorded here and carried into QC. " />
      <Flash error={error} />
      <Card className="max-w-2xl">
        <form action={captureTicket} className="grid gap-4 p-5 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="rst">RST number *</label>
            <input id="rst" name="rst" type="number" min="1" step="1" inputMode="numeric" className="input" required autoFocus />
          </div>
          <div>
            <label className="label" htmlFor="vehicle_no">Vehicle number *</label>
            <input id="vehicle_no" name="vehicle_no" className="input uppercase" placeholder="KA 51 AB 7831" required />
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
          <LiveWeight />
          <WeightInput id="gross_kg" name="gross_kg" label="Gross weight" />
          <WeightInput id="tare_kg" name="tare_kg" label="Tare weight" />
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
          <div>
            <label className="label" htmlFor="vehicle_type">Vehicle type</label>
            <input id="vehicle_type" name="vehicle_type" className="input" list="vehicle-types" placeholder="Truck, tractor trolley…" />
            <datalist id="vehicle-types">
              {["Truck", "Tractor trolley", "DCM / Canter", "Pickup", "Trailer"].map((v) => (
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
