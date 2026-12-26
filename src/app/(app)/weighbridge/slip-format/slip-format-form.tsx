"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import { Card } from "@/components/ui";
import { WeighmentSlip, type Receiving, type SlipTicket } from "@/components/weighment-slip";
import { SLIP_PARTS, slipParts, type SlipParts } from "@/lib/slip-parts";

// Made-up truck, only to show the layout.
const SAMPLE: SlipTicket = {
  id: "sample",
  rst: 101,
  vehicle_no: "UP32NX2425",
  vehicle_type: "10 Tyre",
  direction: "inbound",
  gross_kg: 34665,
  tare_kg: 11240,
  net_kg: 23425,
  weighed_at: "2026-12-26T05:00:00Z",
  second_weighed_at: "2026-12-26T07:30:00Z",
  parties: { name: "Sample Party" },
  material: "Paddy",
  charges: 200,
};
const SAMPLE_QC: Receiving = { qc_status: "posted", party: "Sample Party", broker: "Sample Broker", moisture_pct: 14, bag_status: "received", bags_total: 400, bags_accepted: 398, bags_rejected: 2, claim: null };

function Save() {
  const { pending } = useFormStatus();
  return (
    <button className="btn-primary flex-1 justify-center" disabled={pending}>
      {pending ? "Saving…" : "Save format"}
    </button>
  );
}

export function SlipFormatForm({ initial, action }: { initial: SlipParts; action: (fd: FormData) => Promise<void> }) {
  const [parts, setParts] = useState(initial);
  return (
    <div className="grid items-start gap-5 xl:grid-cols-[340px_1fr]">
      <Card title="Print on the slip">
        <form action={action} className="p-4">
          <input type="hidden" name="parts" value={JSON.stringify(parts)} />
          <ul className="space-y-1">
            {SLIP_PARTS.map((p) => (
              <li key={p.key}>
                <label className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 text-[14px] hover:bg-canvas">
                  <input type="checkbox" className="size-4 accent-[#1f6b32]" checked={parts[p.key]} onChange={(e) => setParts({ ...parts, [p.key]: e.target.checked })} />
                  {p.label}
                </label>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex gap-2">
            <Save />
            <button type="button" className="btn-secondary" onClick={() => setParts(slipParts({}))}>
              Standard
            </button>
          </div>
        </form>
      </Card>
      <Card title="Preview (sample truck)">
        <div className="overflow-x-auto p-4">
          <div className="min-w-[640px]">
            <WeighmentSlip t={SAMPLE} rcv={SAMPLE_QC} order={{ order_no: "PO-12", variety: "Hybrid Paddy", broker: "Sample Broker" }} parts={parts} />
          </div>
        </div>
      </Card>
    </div>
  );
}
