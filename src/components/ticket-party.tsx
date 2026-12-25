"use client";

import { useState } from "react";

export type TicketSauda = {
  line_id: string;
  label: string;
  party_id: string | null;
  party: string | null;
  broker_id: string | null;
  broker: string | null;
};
export type Option = { id: string; name: string };

/**
 * Purchase or sale, and the PO / SO, on the weighing screen.
 *
 * The sauda is optional. When the operator does not know it, the truck is weighed all the
 * same and waits in Assign sauda, where it is assigned and the accountant approves it.
 * The list follows the movement: purchase orders in, sales orders out.
 */
export function TicketParty({
  purchaseSaudas,
  salesSaudas,
  parties,
  customers,
  brokers,
}: {
  purchaseSaudas: TicketSauda[];
  salesSaudas: TicketSauda[];
  parties: Option[];
  customers: Option[];
  brokers: Option[];
}) {
  const [direction, setDirection] = useState<"inbound" | "outbound">("inbound");
  const [lineId, setLineId] = useState("");
  const inbound = direction === "inbound";
  const saudas = inbound ? purchaseSaudas : salesSaudas;
  const picked = saudas.find((s) => s.line_id === lineId);
  const order = inbound ? "PO" : "SO";

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <fieldset className="sm:col-span-2">
        <legend className="label">Purchase or sale? *</legend>
        <div className="grid grid-cols-2 gap-2">
          {(
            [
              ["inbound", "Purchase (PO)", "Coming in loaded"],
              ["outbound", "Sale (SO)", "Going out to load"],
            ] as const
          ).map(([d, label, hint]) => (
            <label key={d} className="flex cursor-pointer items-center gap-2 rounded-lg border-2 border-line px-3 py-2 has-[:checked]:border-[#1f6b32] has-[:checked]:bg-[#f1faf4]">
              <input
                type="radio"
                name="direction"
                value={d}
                checked={direction === d}
                onChange={() => {
                  setDirection(d);
                  // The sauda belonged to the other kind of order.
                  setLineId("");
                }}
                className="size-4 accent-[#1f6b32]"
              />
              <span>
                <span className="block text-[14px] font-bold text-ink">{label}</span>
                <span className="block text-[12px] text-muted">{hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="sm:col-span-2">
        <label className="label" htmlFor="sauda_line_id">
          {inbound ? "Purchase order (PO)" : "Sales order (SO)"}
        </label>
        <select id="sauda_line_id" name="sauda_line_id" className="input" value={lineId} onChange={(e) => setLineId(e.target.value)}>
          <option value="">{order} not known: send to Assign sauda</option>
          {saudas.map((s) => (
            <option key={s.line_id} value={s.line_id}>
              {s.label}
            </option>
          ))}
        </select>
        {picked ? (
          <p className="mt-1 text-[13px] text-ink">
            <b>{picked.party ?? "Party not known yet"}</b> · {picked.broker ?? "no broker"}
            <input type="hidden" name="party_id" value={picked.party_id ?? ""} />
            <input type="hidden" name="broker_id" value={picked.broker_id ?? ""} />
          </p>
        ) : (
          <p className="mt-1 text-xs text-slate-500">You can save without it. The {order} is assigned later and the accountant approves it before QC.</p>
        )}
      </div>

      {!picked && (
        <>
          <div>
            <label className="label" htmlFor="party_id">
              {inbound ? "Party" : "Customer"} (if known)
            </label>
            <select key={direction} id="party_id" name="party_id" className="input" defaultValue="">
              <option value="">Not known yet</option>
              {(inbound ? parties : customers).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="broker_id">
              Broker (if known)
            </label>
            <select id="broker_id" name="broker_id" className="input" defaultValue="">
              <option value="">Not known yet</option>
              {brokers.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
        </>
      )}
    </div>
  );
}
