"use client";

import { useState } from "react";

export type TicketSauda = {
  line_id: string;
  label: string;
  party_id: string | null;
  broker_id: string | null;
};
export type Option = { id: string; name: string };

/**
 * Movement, sauda, party and broker on the weighbridge ticket.
 *
 * The weighbridge operator knows which sauda the lorry came against; the QC man
 * at the unloading point does not, which is why these moved here. Picking the
 * sauda fills the party and the broker, and either can still be set by hand for
 * a truck that arrived without one.
 *
 * The sauda list follows the movement: purchase orders inbound, sales orders
 * outbound, so a lorry can never be booked against the wrong kind of order.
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
  const [partyId, setPartyId] = useState("");
  const [brokerId, setBrokerId] = useState("");

  const inbound = direction === "inbound";
  const saudas = inbound ? purchaseSaudas : salesSaudas;
  const partyOptions = inbound ? parties : customers;

  const pickDirection = (d: "inbound" | "outbound") => {
    setDirection(d);
    // The sauda belonged to the other kind of order, so it cannot carry over.
    setLineId("");
    setPartyId("");
    setBrokerId("");
  };

  const pickSauda = (id: string) => {
    setLineId(id);
    const s = saudas.find((x) => x.line_id === id);
    if (s) {
      setPartyId(s.party_id ?? "");
      setBrokerId(s.broker_id ?? "");
    }
  };

  return (
    <>
      <div>
        <label className="label" htmlFor="direction">
          Movement *
        </label>
        <select
          id="direction"
          name="direction"
          className="input"
          required
          value={direction}
          onChange={(e) => pickDirection(e.target.value as "inbound" | "outbound")}
        >
          <option value="inbound">Inbound (purchase / unloading)</option>
          <option value="outbound">Outbound (sales / loading)</option>
        </select>
      </div>

      <div>
        <label className="label" htmlFor="po_line_id">
          Sauda ({inbound ? "purchase order" : "sales order"})
        </label>
        <select id="po_line_id" name="po_line_id" className="input" value={lineId} onChange={(e) => pickSauda(e.target.value)}>
          <option value="">No sauda / choose the party below</option>
          {saudas.map((s) => (
            <option key={s.line_id} value={s.line_id}>
              {s.label}
            </option>
          ))}
        </select>
        <p className="mt-1 text-xs text-slate-500">Picking the sauda fills the party and broker, and carries its rate to the purchase slip.</p>
      </div>

      <div>
        <label className="label" htmlFor="party_id">
          {inbound ? "Party (supplier)" : "Party (customer)"}
        </label>
        <select id="party_id" name="party_id" className="input" value={partyId} onChange={(e) => setPartyId(e.target.value)}>
          <option value="">{inbound ? "Not known yet" : "Select"}</option>
          {partyOptions.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>

      <div>
        <label className="label" htmlFor="broker_id">
          Broker
        </label>
        <select id="broker_id" name="broker_id" className="input" value={brokerId} onChange={(e) => setBrokerId(e.target.value)}>
          <option value="">No broker (no brokerage)</option>
          {brokers.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
      </div>
    </>
  );
}
