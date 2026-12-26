"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import { approveSauda, changeSauda } from "@/lib/sauda-approval-actions";

export type SaudaChoice = { line_id: string; order_no: string; party: string | null; broker_id: string | null; broker?: string | null; variety: string; remaining_kg: number | null };

function Go({ children, disabled }: { children: React.ReactNode; disabled?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button className="btn-primary" disabled={disabled || pending}>
      {pending ? "Saving…" : children}
    </button>
  );
}

/** Approve the PO / SO on a truck, or put the right one on (which approves it). */
export function SaudaApprovalButtons({
  ticketId,
  lineId,
  rst,
  direction,
  poLines,
  soLines,
  back,
  approved = false,
}: {
  ticketId: string;
  lineId: string;
  rst: number;
  direction: "inbound" | "outbound";
  poLines: SaudaChoice[];
  soLines: SaudaChoice[];
  back: string;
  approved?: boolean;
}) {
  const [kind, setKind] = useState<"po" | "so">(direction === "outbound" ? "so" : "po");
  const [broker, setBroker] = useState("");
  const [line, setLine] = useState("");
  const all = (kind === "po" ? poLines : soLines).filter((l) => l.line_id !== lineId);
  const brokers = [...new Map(all.filter((l) => l.broker_id).map((l) => [l.broker_id!, l.broker ?? "Broker"] as const)).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const list = broker ? all.filter((l) => (l.broker_id ?? "none") === broker) : all;
  const hidden = (
    <>
      <input type="hidden" name="ticket_id" value={ticketId} />
      <input type="hidden" name="rst" value={rst} />
      <input type="hidden" name="back" value={back} />
    </>
  );
  return (
    <div className="flex flex-wrap items-start gap-2">
      {!approved && (
        <form action={approveSauda}>
          {hidden}
          <input type="hidden" name="line_id" value={lineId} />
          <Go>Approve</Go>
        </form>
      )}
      <details>
        <summary className="btn-secondary cursor-pointer list-none">Change sauda</summary>
        <form action={changeSauda} className="mt-2 grid w-64 gap-2">
          {hidden}
          <select
            name="kind"
            className="input"
            aria-label="Purchase or sale"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as "po" | "so");
              setBroker("");
              setLine("");
            }}
          >
            <option value="po">Purchase (PO)</option>
            <option value="so">Sale (SO)</option>
          </select>
          <select
            className="input"
            aria-label="Broker"
            value={broker}
            onChange={(e) => {
              setBroker(e.target.value);
              setLine("");
            }}
          >
            <option value="">All brokers</option>
            <option value="none">No broker</option>
            {brokers.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select name="line_id" className="input" aria-label="Correct sauda" value={line} onChange={(e) => setLine(e.target.value)} required>
            <option value="">Choose the correct {kind.toUpperCase()}</option>
            {list.map((l) => (
              <option key={l.line_id} value={l.line_id}>
                {l.order_no} · {l.party ?? "party not known"} · {l.variety}
              </option>
            ))}
          </select>
          <Go disabled={!line}>Save and approve</Go>
        </form>
      </details>
    </div>
  );
}
