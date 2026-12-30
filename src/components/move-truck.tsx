"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import { moveTruckPo } from "@/lib/order-actions";

export type PoChoice = { line_id: string; order_no: string; broker: string | null; party: string | null; variety_id: string; remaining_kg: number | null };

function Go({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button className="btn-primary py-1 text-xs" disabled={disabled || pending}>
      {pending ? "Moving…" : "Move truck"}
    </button>
  );
}

/** Puts a truck of this sauda on another open PO of the same variety; the POs are grouped by broker. */
export function MoveTruck({ poId, ticketId, rst, fromLine, choices, posted }: { poId: string; ticketId: string; rst: number; fromLine: string; choices: PoChoice[]; posted: boolean }) {
  const [to, setTo] = useState("");
  const brokers = [...new Set(choices.map((c) => c.broker ?? ""))].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  return (
    <details>
      <summary className="btn-secondary inline-flex cursor-pointer list-none py-1 text-xs">Change PO</summary>
      <form action={moveTruckPo} className="mt-2 grid w-64 justify-items-start gap-2 text-left">
        <input type="hidden" name="po_id" value={poId} />
        <input type="hidden" name="ticket_id" value={ticketId} />
        <input type="hidden" name="rst" value={rst} />
        <input type="hidden" name="from_line" value={fromLine} />
        <select name="to_line" className="input" aria-label={`Correct PO for RST ${rst}`} value={to} onChange={(e) => setTo(e.target.value)} required>
          <option value="">{choices.length ? "Choose the correct PO" : "No other open PO of this variety"}</option>
          {brokers.map((b) => (
            <optgroup key={b} label={b || "No broker"}>
              {choices
                .filter((c) => (c.broker ?? "") === b)
                .map((c) => (
                  <option key={c.line_id} value={c.line_id}>
                    {c.order_no} · {c.party ?? "No party name"}
                    {c.remaining_kg == null ? "" : ` · ${(Number(c.remaining_kg) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })} q left`}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        {posted && <p className="text-[11px] text-muted">The slip takes the new PO&apos;s rate, broker and party.</p>}
        <Go disabled={!to} />
      </form>
    </details>
  );
}
