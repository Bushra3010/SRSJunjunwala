import { inWords } from "@/lib/words";
import type { SlipParts } from "@/lib/slip-parts";

export type SlipTicket = {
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
export type Receiving = {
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


export type SlipOrder = { order_no: string | null; variety: string | null; broker: string | null };

/** The weighment slip, laid out as the weighbridge has always printed it. `parts` says what is on it (Weighbridge -> Slip format). */
export function WeighmentSlip({ t, rcv, order, parts }: { t: SlipTicket; rcv: Receiving | null; order: SlipOrder | null; parts: SlipParts }) {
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
      <div className="slip-doc max-w-3xl bg-white p-6 uppercase text-black" style={{ fontFamily: '"Times New Roman", Times, "Liberation Serif", serif' }}>
        {parts.title && <div className="border-t border-black pt-2 text-center text-[17px] font-bold underline">Weighment Slip</div>}
        <div className="grid grid-cols-2 gap-x-8 border-b border-black pb-2 text-[16px]">
          <div>
            {parts.rst && <Row label="RST No" value={t.rst} />}
            {parts.vehicle_no && <Row label="Vehicle No" value={t.vehicle_no} />}
            {parts.party && <Row label="Party Name" value={t.parties?.name ?? ""} />}
            {parts.broker && <Row label="Broker" value={order?.broker ?? ""} />}
            {parts.charges && <Row label="Charges" value={t.charges == null ? "" : `${Number(t.charges).toFixed(2)} Rs`} />}
          </div>
          <div>
            {parts.date && <Row label="Date" value={day(t.weighed_at)} />}
            {parts.vehicle_type && <Row label="Vehicle Type" value={t.vehicle_type ?? ""} />}
            {parts.material && <Row label="Material" value={t.material ?? ""} />}
            {parts.order_no && <Row label={t.direction === "inbound" ? "PO No" : "SO No"} value={order?.order_no ?? ""} />}
            {parts.variety && <Row label="Variety" value={order?.variety ?? ""} />}
          </div>
        </div>
        <div className="border-b border-black py-1">
          {parts.gross && <Weight label="Gross Weight" value={kgText(t.gross_kg)} at={parts.weigh_times && t.gross_kg !== null && grossAt ? `Date : ${stamp(grossAt)}` : ""} />}
          {parts.tare && <Weight label="Tare Weight" value={kgText(t.tare_kg)} at={parts.weigh_times && t.tare_kg !== null && tareAt ? `Date : ${stamp(tareAt)}` : ""} />}
          {parts.net && <Weight label="Net Weight" value={net === null ? "" : `${net} KG`} at={net === null || !parts.net_words ? "" : `${inWords(net)} KG ONLY`} />}
        </div>
        {rcv && (
          <p className={`${parts.qc ? "" : "slip-qc "}border-b border-black py-2 text-[14px] leading-relaxed`}>
            <b className="mr-2 uppercase">Receiving</b>
            Party: <b className="uppercase">{rcv.party ?? t.parties?.name ?? "—"}</b> · Broker: <b className="uppercase">{rcv.broker ?? "—"}</b> · Moisture:{" "}
            <b>{rcv.moisture_pct != null ? `${rcv.moisture_pct}%` : "—"}</b> · Bags: <b>{rcv.bag_status === "returned" ? "Returned" : rcv.bag_status === "received" ? "Received" : "—"}</b> ·
            Accepted: <b>{rcv.bags_accepted}</b> · Rejected: <b>{rcv.bags_rejected}</b> · Claim: <b>{claimText(rcv.claim)}</b>
          </p>
        )}
        {parts.signatures && (
        <div className="flex justify-between pt-2 text-[12px]">
          <span>Driver Signature</span>
          <span>Operator Signature</span>
        </div>
        )}
      </div>
  );
}
