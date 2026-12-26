"use client";

import { useMemo, useState } from "react";
import { useFormStatus } from "react-dom";

export type SaudaLine = {
  line_id: string;
  order_no: string;
  party: string | null;
  broker_id: string | null;
  broker?: string | null;
  variety_id: string;
  variety: string;
  ordered_kg: number;
  remaining_kg: number | null;
  /** Set when the sauda is booked as vehicles: each truck takes one vehicle off it. */
  vehicle_type: string | null;
  vehicle_count: number | null;
  vehicles_left: number | null;
};
type Opt = { id: string; name: string };

const q = (kg: number | null | undefined) =>
  kg == null ? "—" : `${(Number(kg) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} q`;

function Submit({ disabled, sale }: { disabled: boolean; sale: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button className="btn-primary min-h-11 w-full text-[15px]" disabled={disabled || pending}>
      {pending ? "Saving…" : sale ? "Submit SO" : "Submit PO"}
    </button>
  );
}

/**
 * Broker -> the open POs of that broker (a variety narrows them) -> tick one or more.
 * The POs are filled in the order ticked: each takes what it has left, the last takes the rest.
 */
export function AssignForm({
  ticketId,
  rst,
  brokers,
  varieties,
  lines,
  soLines,
  parties,
  grossKg,
  allowanceKg,
  initial,
  action,
}: {
  ticketId: string;
  rst: number;
  brokers: Opt[];
  varieties: Opt[];
  lines: SaudaLine[];
  /** Open sales orders, for a truck that is a sale. */
  soLines: SaudaLine[];
  parties: string[];
  grossKg: number | null;
  allowanceKg: number;
  initial: { kind: "po" | "so"; broker_id: string; variety_id: string; po_line_ids: string[]; so_line_id: string; party: string };
  action: (fd: FormData) => Promise<void>;
}) {
  // "" = not chosen yet, "none" = no broker (no brokerage on the slip).
  const [broker, setBroker] = useState(initial.broker_id || (initial.po_line_ids.length ? "none" : ""));
  const [variety, setVariety] = useState(initial.variety_id);
  const [picked, setPicked] = useState<string[]>(initial.po_line_ids);
  const [party, setParty] = useState(initial.party);
  // Purchase (PO) or sale (SO): the machine sends every truck as a purchase, the operator says which it is.
  const [kind, setKind] = useState<"po" | "so">(initial.kind);
  const [soLine, setSoLine] = useState(initial.so_line_id);
  const soMatches = useMemo(() => (variety ? soLines.filter((l) => l.variety_id === variety) : []), [soLines, variety]);
  const so = soMatches.find((l) => l.line_id === soLine);

  const matches = useMemo(
    () =>
      broker
        ? lines.filter((l) => (!variety || l.variety_id === variety) && (broker === "none" ? l.broker_id == null : l.broker_id === broker))
        : [],
    [lines, broker, variety],
  );
  const chosen = picked.map((id) => matches.find((l) => l.line_id === id)).filter((l): l is SaudaLine => !!l);
  const first = chosen[0];
  // One truck is one variety as well.
  const otherVariety = first && chosen.some((l) => l.variety_id !== first.variety_id);
  // One truck is one party: the first PO with a party decides it.
  const poParty = chosen.find((l) => l.party)?.party ?? null;
  const otherParty = poParty ? chosen.find((l) => l.party && l.party !== poParty) : undefined;
  const leftKg = chosen.reduce((a, l) => a + Math.max(0, Number(l.remaining_kg ?? 0)), 0);

  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const reset = () => setPicked([]);

  return (
    <form action={action} className="space-y-5">
      <input type="hidden" name="ticket_id" value={ticketId} />
      <input type="hidden" name="rst" value={rst} />
      <input type="hidden" name="kind" value={kind} />
      {kind === "so" ? (
        <>
          <input type="hidden" name="so_line_id" value={so?.line_id ?? ""} />
          <input type="hidden" name="po_no" value={so?.order_no ?? ""} />
        </>
      ) : (
        <>
          <input type="hidden" name="broker_id" value={broker === "none" ? "" : broker} />
          {chosen.map((l) => (
            <input key={l.line_id} type="hidden" name="po_line_ids" value={l.line_id} />
          ))}
          <input type="hidden" name="po_no" value={chosen.map((l) => l.order_no).join(" + ")} />
        </>
      )}

      <fieldset>
        <legend className="label">2. Purchase or sale?</legend>
        <div className="mt-1 grid grid-cols-2 gap-2" role="radiogroup">
          {(
            [
              ["po", "Purchase (PO)", "Paddy coming in"],
              ["so", "Sale (SO)", "Lorry going out to load"],
            ] as const
          ).map(([k, label, hint]) => (
            <label
              key={k}
              className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border-2 border-line p-3 has-[:checked]:border-[#1f6b32] has-[:checked]:bg-[#f1faf4]"
            >
              <input
                type="radio"
                name="kind_pick"
                checked={kind === k}
                onChange={() => {
                  setKind(k);
                  reset();
                  setSoLine("");
                }}
                className="size-4 accent-[#1f6b32]"
              />
              <span>
                <span className="block font-bold text-ink">{label}</span>
                <span className="block text-[12px] font-normal text-muted">{hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {kind === "so" ? (
        <>
          <label className="label block">
            3. Variety
            <select
              className="input mt-1 min-h-11"
              value={variety}
              onChange={(e) => {
                setVariety(e.target.value);
                setSoLine("");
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
          <fieldset>
            <legend className="label">4. Sales order (sauda)</legend>
            {!variety ? (
              <p className="rounded-lg bg-canvas p-3 text-[13px] text-muted">Choose the variety to see its open SOs.</p>
            ) : soMatches.length === 0 ? (
              <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-[13px] text-amber-900">
                No open SO for this variety. Ask commercial to make the SO, then come back.
              </p>
            ) : (
              <div className="space-y-2">
                {soMatches.map((l) => (
                  <label
                    key={l.line_id}
                    className="flex cursor-pointer items-center gap-3 rounded-lg border-2 border-line p-3 has-[:checked]:border-[#1f6b32] has-[:checked]:bg-[#f1faf4]"
                  >
                    <input type="radio" name="so_pick" checked={soLine === l.line_id} onChange={() => setSoLine(l.line_id)} className="size-4 accent-[#1f6b32]" aria-label={`Use ${l.order_no}`} />
                    <span className="min-w-0 flex-1">
                      <span className="block font-bold text-ink">{l.order_no}</span>
                      <span className="block text-[13px] text-muted">
                        {l.party ?? "Customer not set"} · {l.variety}
                        {l.broker ? ` · ${l.broker}` : ""}
                      </span>
                    </span>
                    <span className="text-right text-[12px] tabular-nums text-muted">
                      Left <b className={Number(l.remaining_kg ?? 0) <= 0 ? "text-danger" : "text-ink"}>{q(l.remaining_kg)}</b>
                      <span className="block">of {q(l.ordered_kg)}</span>
                    </span>
                  </label>
                ))}
                <p className="rounded-lg bg-canvas p-3 text-[12px] text-muted">
                  This truck becomes a sales truck: its first weight{grossKg != null ? ` (${q(grossKg)})` : ""} is taken as the empty weight, and the
                  weight after loading completes it. It goes to Sales QC with this SO.
                </p>
              </div>
            )}
          </fieldset>
        </>
      ) : (
      <>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="label">
          3. Broker
          <select
            className="input mt-1 min-h-11"
            value={broker}
            onChange={(e) => {
              setBroker(e.target.value);
              reset();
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
          4. Variety <span className="font-normal text-muted">(optional)</span>
          <select
            className="input mt-1 min-h-11"
            value={variety}
            onChange={(e) => {
              setVariety(e.target.value);
              reset();
            }}
          >
            <option value="">All varieties</option>
            {varieties.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      <fieldset>
        <legend className="label">5. Purchase order (sauda)</legend>
        {!broker ? (
          <p className="rounded-lg bg-canvas p-3 text-[13px] text-muted">Choose the broker to see their open POs.</p>
        ) : matches.length === 0 ? (
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-[13px] text-amber-900">
            No open PO {broker === "none" ? "without a broker" : "of this broker"}{variety ? " for this variety" : ""}. Ask commercial to make the PO, then come back.
          </p>
        ) : (
          <div className="space-y-2">
            <p className="text-[12px] text-muted">
              Tick one PO, or more when the first does not have enough left. They are filled in the order you tick them; the last one takes the rest.
            </p>
            {matches.map((l) => {
              const n = picked.indexOf(l.line_id);
              return (
                <label
                  key={l.line_id}
                  className="flex cursor-pointer items-center gap-3 rounded-lg border-2 border-line p-3 has-[:checked]:border-[#1f6b32] has-[:checked]:bg-[#f1faf4]"
                >
                  <input type="checkbox" checked={n >= 0} onChange={() => toggle(l.line_id)} className="size-4 accent-[#1f6b32]" aria-label={`Use ${l.order_no}`} />
                  <span
                    className={`grid size-6 shrink-0 place-items-center rounded-full text-[12px] font-bold ${n >= 0 ? "bg-[#1f6b32] text-white" : "bg-canvas text-muted"}`}
                    aria-hidden
                  >
                    {n >= 0 ? n + 1 : ""}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-bold text-ink">{l.order_no}</span>
                    <span className="block text-[13px] text-muted">
                      {l.party ?? "Party not known yet"} · {l.variety}
                    </span>
                  </span>
                  {l.vehicle_type ? (
                    <span className="text-right text-[12px] tabular-nums text-muted">
                      Left <b className={Number(l.vehicles_left ?? 0) <= 0 ? "text-danger" : "text-ink"}>{l.vehicles_left ?? 0}</b> of {l.vehicle_count}
                      <span className="block capitalize">{l.vehicle_type}</span>
                    </span>
                  ) : (
                    <span className="text-right text-[12px] tabular-nums text-muted">
                      Left <b className={Number(l.remaining_kg ?? 0) <= 0 ? "text-danger" : "text-ink"}>{q(l.remaining_kg)}</b>
                      <span className="block">of {q(l.ordered_kg)}</span>
                    </span>
                  )}
                </label>
              );
            })}
            {chosen.length > 0 && (
              <div className="rounded-lg bg-canvas p-3 text-[13px]">
                <p>
                  {chosen.length === 1 ? "This PO has" : `These ${chosen.length} POs have`} <b>{q(leftKg)}</b> left
                  {grossKg != null && (
                    <>
                      {" "}
                      · truck gross <b>{q(grossKg)}</b> (the net is known after unloading)
                    </>
                  )}
                  .
                </p>
                <p className="mt-1 text-[12px] text-muted">
                  {chosen[0]?.vehicle_type
                    ? `${chosen[0].order_no} is booked by ${chosen[0].vehicle_type}: this truck takes one ${chosen[0].vehicle_type} off it, whatever it weighs.`
                    : `Up to ${q(allowanceKg)} over the last PO is charged at the same rate. More than that, the slip goes to accounts flagged.`}
                </p>
              </div>
            )}
            {otherVariety && <p className="rounded-lg border border-red-200 bg-red-50 p-3 text-[13px] text-red-800">These POs are for different varieties. One truck is one variety: untick one of them.</p>}
            {otherParty && (
              <p className="rounded-lg border border-red-200 bg-red-50 p-3 text-[13px] text-red-800">
                {otherParty.order_no} belongs to {otherParty.party}, not {poParty}. One truck is one party: untick one of them.
              </p>
            )}
          </div>
        )}
      </fieldset>

      {first && (
        <div>
          <label className="label" htmlFor="party_name">
            6. Party <span className="font-normal text-muted">(optional)</span>
          </label>
          {poParty ? (
            <p className="mt-1 rounded-lg bg-canvas p-3 text-[13px] text-ink">
              <b>{poParty}</b> <span className="text-muted">— the party on {chosen.length > 1 ? "these POs" : "this PO"}</span>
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

      </>
      )}

      <Submit sale={kind === "so"} disabled={kind === "so" ? !so : !first || !!otherParty || otherVariety} />
    </form>
  );
}
