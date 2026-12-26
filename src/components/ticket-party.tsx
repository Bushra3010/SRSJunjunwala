"use client";

import { useState } from "react";

export type TicketSauda = {
  line_id: string;
  order_no: string;
  variety: string;
  party_id: string | null;
  party: string | null;
  broker_id: string | null;
};
export type Option = { id: string; name: string };

/**
 * Purchase or sale, and the PO / SO, on the weighing screen.
 *
 * The sauda is optional. When the operator does not know it, the truck is weighed all the
 * same and waits in Assign sauda, where it is assigned and the accountant approves it.
 * Purchase: the broker first, then only that broker's POs. Sale: SO number and variety only.
 */
export function TicketParty({
  purchaseSaudas,
  salesSaudas,
  parties,
  brokers,
  recalled,
}: {
  purchaseSaudas: TicketSauda[];
  salesSaudas: TicketSauda[];
  parties: Option[];
  brokers: Option[];
  /** A truck back for its second weight: purchase or sale is settled, the rest starts as it was filled in. */
  recalled?: { direction: "inbound" | "outbound"; party_id: string | null; broker_id: string | null };
}) {
  const [direction, setDirection] = useState<"inbound" | "outbound">(recalled?.direction ?? "inbound");
  // "" = not chosen, "none" = POs without a broker.
  const [broker, setBroker] = useState(recalled?.broker_id ?? "");
  const [lineId, setLineId] = useState("");
  const inbound = direction === "inbound";
  const count = (id: string | null) => purchaseSaudas.filter((s) => s.broker_id === id).length;
  const saudas = inbound ? (broker ? purchaseSaudas.filter((s) => s.broker_id === (broker === "none" ? null : broker)) : []) : salesSaudas;
  const picked = saudas.find((s) => s.line_id === lineId);
  const order = inbound ? "PO" : "SO";

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {recalled ? (
        <input type="hidden" name="direction" value={direction} />
      ) : (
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
      )}

      {inbound && (
        <div>
          <label className="label" htmlFor="broker_pick">Broker</label>
          <select
            id="broker_pick"
            className="input"
            value={broker}
            onChange={(e) => {
              setBroker(e.target.value);
              setLineId("");
            }}
          >
            <option value="">Not known yet</option>
            <option value="none">No broker{count(null) ? ` (${count(null)} PO)` : ""}</option>
            {brokers.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
                {count(b.id) ? ` (${count(b.id)} PO)` : ""}
              </option>
            ))}
          </select>
          <input type="hidden" name="broker_id" value={broker === "none" ? "" : broker} />
        </div>
      )}
      <div className={inbound ? "" : "sm:col-span-2"}>
        <label className="label" htmlFor="sauda_line_id">
          {inbound ? "Purchase order (PO)" : "Sales order (SO)"}
        </label>
        <select id="sauda_line_id" name="sauda_line_id" className="input" value={lineId} onChange={(e) => setLineId(e.target.value)}>
          <option value="">{inbound && !broker ? "Choose the broker to see the POs" : inbound && !saudas.length ? (broker === "none" ? "No open PO without a broker" : "No open PO of this broker") : `${order} not known: send to Assign sauda`}</option>
          {saudas.map((s) => (
            <option key={s.line_id} value={s.line_id}>
              {s.order_no} · {inbound && s.party ? `${s.party} · ` : ""}
              {s.variety}
            </option>
          ))}
        </select>
        {picked && <input type="hidden" name="party_id" value={picked.party_id ?? ""} />}
        {picked && !inbound && <input type="hidden" name="broker_id" value={picked.broker_id ?? ""} />}
      </div>
      {inbound && !picked && (
        <div className="sm:col-span-2">
          <label className="label" htmlFor="party_id">Party (if known)</label>
          <select id="party_id" name="party_id" className="input" defaultValue={recalled?.party_id ?? ""}>
            <option value="">Not known yet</option>
            {parties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {!picked && <p className="-mt-2 text-xs text-slate-500 sm:col-span-2">You can save without the {order}. It is assigned later and the accountant approves it; QC goes on meanwhile.</p>}
    </div>
  );
}
