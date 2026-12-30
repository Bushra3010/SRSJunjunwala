import { InboxLink } from "@/components/inbox-link";
import Image from "next/image";
import Link from "next/link";
import { ArrowLeft, House, Search, Truck } from "lucide-react";
import { Flash } from "@/components/ui";
import { hasRole, requireModule } from "@/lib/auth";
import { loadVoiceNotes } from "@/lib/qc-voice";
import { VoiceNotes } from "@/components/voice-notes";
import { loadMoistureParams } from "@/lib/slips-server";
import { Clock, OnlineStatus } from "@/app/floor/floor-client";
import { openPurchaseQc, savePurchaseQc } from "./actions";
import { PurchaseForm } from "./purchase-form";

export const dynamic = "force-dynamic";
export const metadata = { title: "Purchase QC · SRS Factory" };

type SP = { q?: string; qc?: string; error?: string; notice?: string };
type Hit = {
  ticket_id: string;
  rst: number;
  vehicle_no: string;
  vehicle_type: string | null;
  gross_kg: number | null;
  tare_kg: number | null;
  net_kg: number | null;
  weighed_at: string;
  ticket_status: string;
  qc_id: string | null;
  qc_status: string | null;
  po_no: string | null;
  party: string | null;
  /** Set with the ticket at the weighbridge; the QC form carries it through. */
  po_line_id?: string | null;
};

/** Every weight the QC man sees is in quintals (1 q = 100 kg). */
const qText = (v: number | null | undefined) => (v == null ? "—" : `${(Number(v) / 100).toFixed(2)} q`);
const STATUS_TEXT: Record<string, string> = {
  draft: "QC draft",
  submitted: "Waiting for posting",
  posted: "Posted",
};

/** Phone screen for the purchase QC man: find the truck by RST / sauda, enter moisture, bags, claim, location. */
export default async function PurchaseQcPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("qc");
  const canEnter = hasRole(profile, ["admin", "qc_unloading", "qc_head"]);

  let body: React.ReactNode;
  if (sp.qc) {
    const { data: qc } = await supabase.from("qc_inbound").select("*, weighbridge_tickets(*)").eq("id", sp.qc).maybeSingle();
    if (!qc) {
      body = <p className="rounded-2xl bg-white p-4 text-[15px]">This QC entry was not found.</p>;
    } else {
      const t = qc.weighbridge_tickets as Hit & { id: string; status: string };
      const editable = qc.status === "draft" && (qc.qc_user === profile.id || hasRole(profile, ["admin", "qc_head"]));
      // Shown only once the entry is posted — by then the truck has been weighed out.
      const weightsVisible = qc.status === "posted";
      const { data: line } = await supabase.from("qc_inbound_lines").select("*").eq("qc_id", qc.id).order("line_no").limit(1).maybeSingle();
      // Shown so the QC man can confirm he is at the right truck. Both are set
      // by the weighbridge operator and are read-only here.
      const [{ data: party }, { data: broker }] = await Promise.all([
        qc.supplier_id ? supabase.from("parties").select("name").eq("id", qc.supplier_id).maybeSingle() : Promise.resolve({ data: null }),
        qc.broker_id ? supabase.from("brokers").select("name").eq("id", qc.broker_id).maybeSingle() : Promise.resolve({ data: null }),
      ]);
      const { data: slip } = await supabase.from("purchase_slips").select("id, slip_no").eq("qc_id", qc.id).neq("status", "cancelled").maybeSingle();
      // The weighbridge operator chose the variety with the sauda; start the QC form on it.
      let saudaVariety: string | undefined;
      if (editable && t.po_line_id) {
        const { data: s } = await supabase.rpc("weighbridge_open_saudas", { p_direction: "inbound" });
        saudaVariety = ((s ?? []) as { line_id: string; variety_id: string }[]).find((x) => x.line_id === t.po_line_id)?.variety_id;
      }
      let form: React.ReactNode = null;
      if (editable) {
        const [locations, varieties, moisture] = await Promise.all([
          supabase.from("locations").select("id, name").eq("active", true).order("name"),
          supabase.from("varieties").select("id, name").eq("active", true).order("name"),
          loadMoistureParams(supabase),
        ]);
        form = (
          <PurchaseForm
            id={qc.id}
            action={savePurchaseQc}
            locations={locations.data ?? []}
            varieties={varieties.data ?? []}
            moisture={moisture}
            saudaVariety={saudaVariety}
            initial={{
              location_id: qc.location_id ?? "",
              variety_id: line?.variety_id ?? saudaVariety ?? "",
              po_line_id: line?.po_line_id ?? t.po_line_id ?? "",
              moisture_pct: line ? String(line.moisture_pct) : "",
              bag_status: qc.bag_status === "returned" ? "returned" : "received",
              passed: line ? String(line.sacks_received - line.rejected_bags - line.returned_sacks) : "",
              rejected: line ? String(line.rejected_bags) : "0",
              claim_details: qc.claim_details ?? "",
              claim_basis: qc.claim_basis === "per_qtl" || qc.claim_basis === "per_qtl_bags" ? qc.claim_basis : "total",
              claim_bags: qc.claim_basis === "per_qtl_bags" && Number(qc.claim_bags) ? String(qc.claim_bags) : "",
              claim_amount:
                qc.claim_basis === "per_qtl" || qc.claim_basis === "per_qtl_bags"
                  ? Number(qc.claim_rate) ? String(qc.claim_rate) : ""
                  : Number(qc.claim_amount) ? String(qc.claim_amount) : "",
              notes: qc.notes ?? "",
            }}
          />
        );
      }
      body = (
        <div className="space-y-5">
          <Link href="/purchase-qc" className="inline-flex min-h-10 items-center gap-1 text-[14px] font-bold text-[#334155]">
            <ArrowLeft className="size-4" /> Find another truck
          </Link>
          <section className="rounded-2xl bg-white p-4 shadow-sm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[12px] font-bold tracking-wide text-[#475569] uppercase">RST {t.rst}</p>
                <p className="text-[24px] font-extrabold">{t.vehicle_no}</p>
                <p className="text-[14px] text-[#475569]">{t.vehicle_type || "Vehicle type not recorded"}</p>
              </div>
              <span className="rounded-full bg-[#eef1f6] px-3 py-1 text-[12px] font-bold text-[#13284b]">{STATUS_TEXT[qc.status] ?? qc.status}</span>
            </div>
            {/*
              The order on the floor is: gross weight, then this QC entry, then the
              truck is unloaded and weighed again for the tare and the net. Until the
              QC is posted the tare and net are not part of the QC man's job, so they
              are not shown — a net weight on this screen would be a weight nobody has
              taken yet, and QC must never be worked backwards from one.
            */}
            <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
              <div className="rounded-xl bg-[#f6f7fa] p-2">
                <dt className="text-[11px] font-bold text-[#475569] uppercase">Gross</dt>
                <dd className="text-[15px] font-extrabold tabular-nums">{qText(t.gross_kg)}</dd>
              </div>
              {weightsVisible ? (
                <>
                  <div className="rounded-xl bg-[#f6f7fa] p-2">
                    <dt className="text-[11px] font-bold text-[#475569] uppercase">Tare</dt>
                    <dd className="text-[15px] font-extrabold tabular-nums">{qText(t.tare_kg)}</dd>
                  </div>
                  <div className="rounded-xl bg-[#f6f7fa] p-2">
                    <dt className="text-[11px] font-bold text-[#475569] uppercase">Net</dt>
                    <dd className="text-[15px] font-extrabold tabular-nums">{qText(t.net_kg)}</dd>
                  </div>
                </>
              ) : (
                <div className="col-span-2 flex flex-col justify-center rounded-xl border border-dashed border-[#d7dde8] bg-white p-2">
                  <dt className="text-[11px] font-bold text-[#475569] uppercase">Tare &amp; net</dt>
                  <dd className="text-[13px] font-semibold text-[#475569]">After unloading</dd>
                </div>
              )}
            </dl>
            {!weightsVisible && (
              <p className="mt-2 text-[13px] text-[#475569]">
                Record the QC from the truck itself. The tare and net are weighed after unloading, and the entry is posted once the sauda is approved.
              </p>
            )}
            <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 border-t border-[#eef1f6] pt-3 text-[14px]">
              <dt className="text-[#475569]">Party</dt>
              <dd className="text-right font-bold">{party?.name ?? "Not set at the weighbridge"}</dd>
              <dt className="text-[#475569]">Broker</dt>
              <dd className="text-right font-bold">{broker?.name ?? "—"}</dd>
            </dl>
            {!party?.name && (
              <p className="mt-2 rounded-xl bg-[#f6f7fa] p-3 text-[13px] text-[#475569]">
                No party on this truck yet. Carry on with the QC; the weighbridge and accounts add the party and sauda later.
              </p>
            )}
            {slip && (
              <p className="mt-3 text-[14px] font-semibold text-[#14632f]">
                Purchase slip {slip.slip_no} is ready{hasRole(profile, ["admin", "accountant", "management", "qc_head"]) ? " — " : "."}
                {hasRole(profile, ["admin", "accountant", "management", "qc_head"]) && (
                  <Link className="underline" href={`/purchase-slips/${slip.id}`}>
                    open slip
                  </Link>
                )}
              </p>
            )}
          </section>
          {form ?? (
            <p className="rounded-2xl bg-white p-4 text-[15px] text-[#475569] shadow-sm">
              {qc.status === "draft"
                ? "This entry belongs to another QC operator."
                : qc.status === "posted"
                  ? "This entry is posted and can no longer be changed here. If something is wrong, the QC head can reverse it."
                  : "This entry is sent for posting. If something is wrong, the QC head can return it to you."}
            </p>
          )}
          {hasRole(profile, ["admin", "qc_unloading", "qc_head"]) && (
            <VoiceNotes qcId={qc.id} notes={await loadVoiceNotes(supabase, qc.id, profile.id)} canRecord />
          )}
        </div>
      );
    }
  } else {
    const { data } = await supabase.rpc("purchase_qc_search", { p_query: sp.q ?? "" });
    const hits = (data ?? []) as Hit[];
    body = (
      <div className="space-y-4">
        <section className="space-y-2">
          <h2 className="text-[16px] font-extrabold">
            <span className="mr-1.5 text-[#c08a24]">01.</span>RST search
          </h2>
          <form className="flex gap-2" role="search">
            <input
              name="q"
              defaultValue={sp.q ?? ""}
              inputMode="search"
              placeholder="Search RST / sauda / vehicle number…"
              className="input min-h-12 rounded-xl text-[16px]"
              aria-label="RST, sauda or vehicle number"
            />
            <button className="flex min-h-12 items-center gap-1 rounded-xl bg-[#13284b] px-4 text-[15px] font-bold text-white">
              <Search className="size-4" /> Find
            </button>
          </form>
          <p className="text-[13px] text-[#475569]">Search and select the purchase truck.</p>
        </section>
        {hits.length === 0 && <p className="rounded-2xl bg-white p-4 text-[15px] text-[#475569]">No trucks found{sp.q ? ` for “${sp.q}”` : " waiting for QC"}.</p>}
        <ul className="space-y-2">
          {hits.map((h) => (
            <li key={h.ticket_id}>
              <form action={openPurchaseQc}>
                <input type="hidden" name="ticket_id" value={h.ticket_id} />
                <input type="hidden" name="q" value={sp.q ?? ""} />
                <button
                  disabled={!canEnter}
                  className="flex w-full items-center gap-3 rounded-2xl bg-white p-4 text-left shadow-sm ring-[#c08a24] hover:ring-2 disabled:opacity-60"
                >
                  <Truck className="size-8 shrink-0 text-[#13284b]" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-bold text-[#475569]">RST {h.rst}</span>
                    <span className="block text-[18px] font-extrabold">{h.vehicle_no}</span>
                    <span className="block text-[13px] text-[#475569]">
                      {h.vehicle_type || "Type not recorded"} · Gross {qText(h.gross_kg)}
                      {h.party ? ` · ${h.party}` : ""}
                    </span>
                  </span>
                  <span className="rounded-full bg-[#eef1f6] px-2.5 py-1 text-[11px] font-bold text-[#13284b]">
                    {h.qc_status ? (STATUS_TEXT[h.qc_status] ?? h.qc_status) : "New entry"}
                  </span>
                </button>
              </form>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="min-h-dvh bg-[#eef1f6] pb-10 text-[#0f1f3d]">
      <header className="sticky top-0 z-20 border-b border-[#d7dde8] bg-[#f8f6f1]/95 backdrop-blur">
        <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 py-2.5">
          <Link href="/qc" className="flex shrink-0 items-center gap-2" aria-label="Back to the ERP">
            <Image src="/logo-transparent.png" alt="" width={44} height={44} className="size-10 shrink-0 object-contain" />
          </Link>
          <div className="min-w-0 leading-tight">
            <h1 className="text-[18px] font-extrabold">Purchase QC</h1>
            <p className="text-[11px] font-bold tracking-wide text-[#475569] uppercase">Quality control · purchase entry</p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <span className="hidden sm:block">
              <Clock />
            </span>
            <OnlineStatus />
            <InboxLink />
            <Link href="/qc" className="inline-flex items-center gap-1 rounded-full border border-[#d7dde8] bg-white px-2.5 py-1 text-[12px] font-bold text-[#334155]">
              <House className="size-3.5" /> ERP
            </Link>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-4 pt-4">
        <Flash error={sp.error} notice={sp.notice} />
        {body}
      </main>
    </div>
  );
}
