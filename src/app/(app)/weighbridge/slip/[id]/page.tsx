import Link from "next/link";
import { notFound } from "next/navigation";
import { requireModule } from "@/lib/auth";
import { PrintButton } from "@/components/print-button";
import { SlipPrintOptions } from "@/components/slip-print-options";
import { AutoPrint } from "@/components/auto-print";
import { Flash } from "@/components/ui";
import { inWords } from "@/lib/words";

type SlipTicket = {
  id: string;
  rst: number;
  vehicle_no: string;
  vehicle_type: string | null;
  direction: "inbound" | "outbound";
  gross_kg: number | null;
  tare_kg: number | null;
  net_kg: number | null;
  weighed_at: string;
  parties: { name: string } | null;
  // Present once the slip-details database change is applied.
  material?: string | null;
  charges?: number | null;
  second_weighed_at?: string | null;
};

/** The purchase QC result, as weighment_slip_receiving() returns it (same shape as the weighbridge API). */
type Receiving = {
  qc_status: string;
  party: string | null;
  broker: string | null;
  moisture_pct: number | null;
  bag_status: "received" | "returned" | null;
  bags_total: number;
  bags_accepted: number;
  bags_rejected: number;
  claim: { basis: string; rate_per_qtl: number | null; bags: number | null; amount: number | null; reason: string | null } | null;
};

function claimText(c: Receiving["claim"]) {
  if (!c) return "None";
  const what =
    c.basis === "per_qtl_bags" ? `Rs ${c.rate_per_qtl}/q on ${c.bags} bags` : c.basis === "per_qtl" ? `Rs ${c.rate_per_qtl}/q` : `Rs ${c.amount}`;
  return c.reason ? `${what} (${c.reason})` : what;
}

const IST = "Asia/Kolkata";
const day = (v: string) => new Date(v).toLocaleDateString("en-GB", { timeZone: IST });
const time = (v: string) => new Date(v).toLocaleTimeString("en-US", { timeZone: IST, hour: "2-digit", minute: "2-digit", hour12: true });
const stamp = (v: string | null | undefined) => (v ? `${day(v)} - ${time(v)}` : "");
const kgText = (v: number | null) => (v === null ? "" : `${Math.round(Number(v))} KG`);

/** The weighment slip, laid out as the weighbridge has always printed it. */
export default async function WeighmentSlipPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ print?: string; notice?: string }> }) {
  const { supabase } = await requireModule("weighbridge");
  const { id } = await params;
  const { print, notice } = await searchParams;
  const { data } = await supabase.from("weighbridge_tickets").select("*, parties(name)").eq("id", id).maybeSingle();
  if (!data) notFound();
  const t = data as SlipTicket;
  // Paddy coming in: the QC result can be printed under the weights as the receiving line.
  // The function is missing until its database change is applied; the slip then prints as before.
  let rcv: Receiving | null = null;
  if (t.direction === "inbound") {
    const r = await supabase.rpc("weighment_slip_receiving", { p_ticket: id });
    const v = r.error ? null : (r.data as Receiving | null);
    rcv = v && v.qc_status !== "not_started" ? v : null;
  }

  // The first weighing dates the ticket: gross for a truck coming in, tare for one going out.
  const grossFirst = t.direction === "inbound" ? t.gross_kg !== null : t.tare_kg === null;
  const grossAt = grossFirst ? t.weighed_at : t.second_weighed_at;
  const tareAt = grossFirst ? t.second_weighed_at : t.weighed_at;
  const net = t.net_kg === null ? null : Math.round(Number(t.net_kg));

  const Row = ({ label, value }: { label: string; value: React.ReactNode }) => (
    <div className="flex gap-2">
      <span className="w-32 shrink-0">{label}</span>
      <span>:</span>
      <span className="font-semibold">{value}</span>
    </div>
  );
  const Weight = ({ label, value, at }: { label: string; value: string; at?: string }) => (
    <div className="grid grid-cols-2 items-center gap-4 py-2">
      <div className="flex items-center gap-2 text-[22px]">
        <span className="w-36 shrink-0 leading-tight">{label}</span>
        <span>:</span>
        <span className="whitespace-nowrap font-semibold">{value}</span>
      </div>
      <div className="text-[17px]">{at}</div>
    </div>
  );

  return (
    <>
      {print === "1" && <AutoPrint />}
      <div className="no-print">
        <Flash notice={notice} />
      </div>
      <div className="no-print mb-4 flex flex-wrap gap-2">
        {rcv ? (
          <SlipPrintOptions className="btn-primary" label="Print slip" againLabel="Print again" />
        ) : (
          <PrintButton className="btn-primary" label="Print slip" againLabel="Print again" />
        )}
        <Link href={`/weighbridge?id=${t.id}`} className="btn-secondary">
          Back to ticket
        </Link>
        <Link href="/weighbridge/capture" className="btn-secondary">
          Next truck
        </Link>
      </div>
      <div className="slip-doc max-w-3xl bg-white p-6 font-serif uppercase text-black">
        <div className="border-t border-black pt-2 text-center text-[17px] font-bold normal-case underline">Weighment Slip</div>
        <div className="grid grid-cols-2 gap-x-8 border-b border-black pb-2 text-[16px]">
          <div>
            <Row label="RST No" value={t.rst} />
            <Row label="Vehicle No" value={t.vehicle_no} />
            <Row label="Party Name" value={t.parties?.name ?? ""} />
            <Row label="Charges" value={t.charges == null ? "" : `${Number(t.charges).toFixed(2)} Rs`} />
          </div>
          <div>
            <Row label="Date" value={day(t.weighed_at)} />
            <Row label="Vehicle Type" value={<span className="normal-case">{t.vehicle_type ?? ""}</span>} />
            <Row label="Material" value={<span className="normal-case">{t.material ?? ""}</span>} />
          </div>
        </div>
        <div className="border-b border-black py-1">
          <Weight label="Gross Weight" value={kgText(t.gross_kg)} at={t.gross_kg !== null && grossAt ? `Date : ${stamp(grossAt)}` : ""} />
          <Weight label="Tare Weight" value={kgText(t.tare_kg)} at={t.tare_kg !== null && tareAt ? `Date : ${stamp(tareAt)}` : ""} />
          <Weight label="Net Weight" value={net === null ? "" : `${net} KG`} at={net === null ? "" : `${inWords(net)} KG ONLY`} />
        </div>
        {rcv && (
          <p className="slip-qc border-b border-black py-2 text-[14px] leading-relaxed normal-case">
            <b className="mr-2 uppercase">Receiving</b>
            Party: <b className="uppercase">{rcv.party ?? t.parties?.name ?? "—"}</b> · Broker: <b className="uppercase">{rcv.broker ?? "—"}</b> · Moisture:{" "}
            <b>{rcv.moisture_pct != null ? `${rcv.moisture_pct}%` : "—"}</b> · Bags: <b>{rcv.bag_status === "returned" ? "Returned" : rcv.bag_status === "received" ? "Received" : "—"}</b> ·
            Accepted: <b>{rcv.bags_accepted}</b> · Rejected: <b>{rcv.bags_rejected}</b> · Claim: <b>{claimText(rcv.claim)}</b>
          </p>
        )}
        <div className="flex justify-between pt-2 text-[12px]">
          <span>Driver Signature</span>
          <span>Operator Signature</span>
        </div>
      </div>
    </>
  );
}
