import Link from "next/link";
import { notFound } from "next/navigation";
import { requireModule } from "@/lib/auth";
import { PrintButton } from "@/components/print-button";
import { SlipPrintOptions } from "@/components/slip-print-options";
import { AutoPrint } from "@/components/auto-print";
import { Flash } from "@/components/ui";
import { WeighmentSlip, type Receiving, type SlipOrder, type SlipTicket } from "@/components/weighment-slip";
import { slipParts } from "@/lib/slip-parts";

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

  // Both are missing until their database change is applied; the slip then prints as it always has.
  const { data: format } = await supabase.from("weighment_slip_format").select("parts").maybeSingle();
  const parts = slipParts(format?.parts);
  let order: SlipOrder | null = null;
  if (parts.order_no || parts.variety || parts.broker) order = ((await supabase.rpc("weighment_slip_order", { p_ticket: id })).data as SlipOrder | null) ?? null;

  return (
    <>
      {print === "1" && <AutoPrint />}
      <div className="no-print">
        <Flash notice={notice} />
      </div>
      <div className="no-print mb-4 flex flex-wrap gap-2">
        {rcv && !parts.qc ? (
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
        <Link href="/weighbridge/slip-format" className="btn-secondary">
          Slip format
        </Link>
      </div>
      <WeighmentSlip t={t} rcv={rcv} order={order} parts={parts} />
    </>
  );
}
