"use client";

import { useMemo, useState } from "react";
import { useFormStatus } from "react-dom";

export type SaudaLine = {
  line_id: string;
  order_no: string;
  party: string | null;
  broker_id: string | null;
  variety_id: string;
  variety: string;
  ordered_kg: number;
  remaining_kg: number | null;
};
type Opt = { id: string; name: string };

const q = (kg: number | null | undefined) =>
  kg == null ? "—" : `${(Number(kg) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} q`;

function Submit({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button className="btn-primary min-h-11 w-full text-[15px]" disabled={disabled || pending}>
      {pending ? "Saving…" : "Submit — send to QC"}
    </button>
  );
}

/** Broker -> variety -> the open POs of that broker for that variety -> pick one. */
export function AssignForm({
  ticketId,
  rst,
  brokers,
  varieties,
  lines,
  parties,
  initial,
  action,
}: {
  ticketId: string;
  rst: number;
  brokers: Opt[];
  varieties: Opt[];
  lines: SaudaLine[];
  parties: string[];
  initial: { broker_id: string; variety_id: string; po_line_id: string; party: string };
  action: (fd: FormData) => Promise<void>;
}) {
  // "" = not chosen yet, "none" = no broker (no brokerage on the slip).
  const [broker, setBroker] = useState(initial.broker_id || (initial.po_line_id ? "none" : ""));
  const [variety, setVariety] = useState(initial.variety_id);
  const [lineId, setLineId] = useState(initial.po_line_id);
  const [party, setParty] = useState(initial.party);

  const matches = useMemo(
    () =>
      broker && variety
        ? lines.filter((l) => l.variety_id === variety && (broker === "none" ? l.broker_id == null : l.broker_id === broker))
        : [],
    [lines, broker, variety],
  );
  const chosen = matches.find((l) => l.line_id === lineId);

  return (
    <form action={action} className="space-y-5">
      <input type="hidden" name="ticket_id" value={ticketId} />
      <input type="hidden" name="rst" value={rst} />
      <input type="hidden" name="broker_id" value={broker === "none" ? "" : broker} />
      <input type="hidden" name="po_line_id" value={chosen ? chosen.line_id : ""} />
      <input type="hidden" name="po_no" value={chosen?.order_no ?? ""} />

      <div className="grid gap-4 sm:grid-cols-2">
        <label className="label">
          2. Broker
          <select
            className="input mt-1 min-h-11"
            value={broker}
            onChange={(e) => {
              setBroker(e.target.value);
              setLineId("");
            }}
          >
            <option value="">Choose…</option>
            <option value="none">No broker (no brokerage)</option>
            {brokers.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        <label className="label">
          3. Variety
          <select
            className="input mt-1 min-h-11"
            value={variety}
            onChange={(e) => {
              setVariety(e.target.value);
              setLineId("");
            }}
          >
            <option value="">Choose…</option>
            {varieties.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      <fieldset>
        <legend className="label">4. Purchase order (sauda)</legend>
        {!broker || !variety ? (
          <p className="rounded-lg bg-canvas p-3 text-[13px] text-muted">Choose the broker and the variety to see their open POs.</p>
        ) : matches.length === 0 ? (
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-[13px] text-amber-900">
            No open PO {broker === "none" ? "without a broker" : "of this broker"} for this variety. Ask commercial to make the PO, then come back.
          </p>
        ) : (
          <div className="space-y-2">
            {matches.map((l) => (
              <label
                key={l.line_id}
                className="flex cursor-pointer items-center gap-3 rounded-lg border-2 border-line p-3 has-[:checked]:border-[#1f6b32] has-[:checked]:bg-[#f1faf4]"
              >
                <input type="radio" name="pick" checked={lineId === l.line_id} onChange={() => setLineId(l.line_id)} className="size-4 accent-[#1f6b32]" />
                <span className="min-w-0 flex-1">
                  <span className="block font-bold text-ink">{l.order_no}</span>
                  <span className="block text-[13px] text-muted">
                    {l.party ?? "Party not known yet"} · {l.variety}
                  </span>
                </span>
                <span className="text-right text-[12px] tabular-nums text-muted">
                  Left <b className="text-ink">{q(l.remaining_kg)}</b>
                  <span className="block">of {q(l.ordered_kg)}</span>
                </span>
              </label>
            ))}
          </div>
        )}
      </fieldset>

      {chosen && (
        <div>
          <label className="label" htmlFor="party_name">
            5. Party <span className="font-normal text-muted">(optional)</span>
          </label>
          {chosen.party ? (
            <p className="mt-1 rounded-lg bg-canvas p-3 text-[13px] text-ink">
              <b>{chosen.party}</b> <span className="text-muted">— the party on this PO</span>
            </p>
          ) : (
            <>
              <input
                id="party_name"
                name="party_name"
                list="party-names"
                value={party}
                onChange={(e) => setParty(e.target.value)}
                placeholder="Type the party of this truck, or leave empty"
                autoComplete="off"
                className="input mt-1 min-h-11"
              />
              <datalist id="party-names">
                {parties.map((n) => (
                  <option key={n} value={n} />
                ))}
              </datalist>
              <p className="mt-1 text-[12px] text-muted">
                One PO can have trucks from different parties. A new name is added to the party list. It can also be filled in later on the slip.
              </p>
            </>
          )}
        </div>
      )}

      <Submit disabled={!chosen} />
    </form>
  );
}
