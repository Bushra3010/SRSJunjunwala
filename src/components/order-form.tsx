"use client";

import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { Option, Variety } from "@/lib/types";
import { NEW_PARTY } from "@/lib/new-party";
import type { SoPrefill } from "@/lib/so-paste";
import { VarietyPicker, type VarietyPick } from "@/components/variety-picker";

// Quantity is typed in quintals; the server still receives kilograms.
// A purchase line may be booked as vehicles ("3 trali @2200"): type x count x estimated q each.
type Line = VarietyPick & { id?: string; ordered_q: string; rate_per_qtl: string; by: "weight" | "vehicle"; vehicle_type: string; vehicle_count: string; q_per_vehicle: string };
export const VEHICLES = [
  { key: "pickup", label: "Pickup", range: "50-60 q" },
  { key: "trali", label: "Trali", range: "80-100 q" },
  { key: "trala", label: "Trala", range: "100-200 q" },
  { key: "truck", label: "Truck", range: "250-350 q" },
] as const;
const blank = (): Line => ({ variety_id: "", ordered_q: "", rate_per_qtl: "", by: "weight", vehicle_type: "", vehicle_count: "", q_per_vehicle: "" });
/** Quintals on the line: typed, or vehicles x estimate. */
const lineQ = (l: Line) => (l.by === "vehicle" ? (Number(l.vehicle_count) || 0) * (Number(l.q_per_vehicle) || 0) : Number(l.ordered_q) || 0);

/** Sauda terms kept on a sales order (client's sauda confirmation, 16 Dec). */
export type SaudaTerms = {
  for_place?: string | null;
  billing_name?: string | null;
  packing_kg?: number | null;
  cd_pct?: number | null;
  cd_days?: number | null;
  brokerage_pct?: number | null;
  moisture_max_pct?: number | null;
  daane_g?: number | null;
  kett?: number | null;
  grain_length_mm?: number | null;
  loading_from?: string | null;
};
export type OrderInitial = SaudaTerms & {
  id: string;
  party_id: string | null;
  broker_id?: string | null;
  order_date: string | null;
  due: string | null;
  notes: string | null;
  lines: { id: string; variety_id: string; ordered_kg: number; rate_per_qtl: number | null; vehicle_type?: string | null; vehicle_count?: number | null; kg_per_vehicle?: number | null }[];
};

/** Create form shared by purchase and sales orders; with `initial`, the edit form of one already made. */
export function OrderForm({
  kind,
  parties,
  brokers,
  varieties,
  vehicleKg = {},
  action,
  initial,
  prefill,
}: {
  kind: "purchase" | "sales";
  parties: Option[];
  brokers?: Option[];
  varieties: Variety[];
  /** Default estimated kg per vehicle type (settings vehicle_kg_<type>). */
  vehicleKg?: Record<string, number>;
  action: (fd: FormData) => Promise<void>;
  initial?: OrderInitial;
  /** Values read from a pasted message for a NEW order; the person checks them before saving. */
  prefill?: SoPrefill;
}) {
  const [lines, setLines] = useState<Line[]>(
    initial?.lines.length
      ? initial.lines.map((l) => ({ ...blank(), id: l.id, variety_id: l.variety_id, ordered_q: String(Number(l.ordered_kg) / 100), rate_per_qtl: l.rate_per_qtl == null ? "" : String(l.rate_per_qtl),
          ...(l.vehicle_type ? { by: "vehicle" as const, vehicle_type: l.vehicle_type, vehicle_count: String(l.vehicle_count ?? ""), q_per_vehicle: String(Number(l.kg_per_vehicle) / 100) } : {}) }))
      : prefill?.lines?.length
        ? prefill.lines.map((l) => ({ ...blank(), variety_id: l.variety_id, ordered_q: l.ordered_kg ? String(Number(l.ordered_kg) / 100) : "", rate_per_qtl: l.rate_per_qtl == null ? "" : String(l.rate_per_qtl) }))
        : [blank()],
  );
  const [partyId, setPartyId] = useState(initial?.party_id ?? prefill?.party_id ?? (prefill?.new_party_name ? NEW_PARTY : ""));
  const t = (initial ?? prefill ?? {}) as Partial<OrderInitial>;
  const update = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const totalQ = lines.reduce((s, l) => s + lineQ(l), 0);
  const value = lines.reduce((s, l) => s + lineQ(l) * (Number(l.rate_per_qtl) || 0), 0);
  // What is posted: quintals back to kilograms, which is what the action stores.
  const payload = lines.map((l) =>
    l.by === "vehicle"
      ? {
          ...(l.id ? { id: l.id } : {}),
          variety_id: l.variety_id,
          ordered_kg: Math.round(lineQ(l) * 10000) / 100,
          rate_per_qtl: l.rate_per_qtl,
          vehicle_type: l.vehicle_type,
          vehicle_count: l.vehicle_count,
          kg_per_vehicle: Math.round((Number(l.q_per_vehicle) || 0) * 10000) / 100,
        }
      : { ...(l.id ? { id: l.id } : {}), variety_id: l.variety_id, ordered_kg: Math.round((Number(l.ordered_q) || 0) * 10000) / 100, rate_per_qtl: l.rate_per_qtl },
  );
  const pickVehicle = (i: number, type: string) =>
    update(i, { vehicle_type: type, q_per_vehicle: vehicleKg[type] ? String(vehicleKg[type] / 100) : "" });

  return (
    <form action={action} className="space-y-6 p-5">
      <input type="hidden" name="lines_json" value={JSON.stringify(payload)} />
      {initial && <input type="hidden" name="id" value={initial.id} />}
      <div className="grid gap-4 sm:grid-cols-3">
        <div className={partyId === NEW_PARTY ? "sm:col-span-3" : undefined}>
          <label className="label" htmlFor="party_id">{kind === "purchase" ? "Supplier (party)" : "Customer *"}</label>
          <select id="party_id" name="party_id" className="input" required={kind !== "purchase"} value={partyId} onChange={(e) => setPartyId(e.target.value)}>
            <option value="" disabled={kind !== "purchase"}>
              {kind === "purchase" ? "Not known yet" : "Select"}
            </option>
            <option value={NEW_PARTY}>+ Add a new {kind === "purchase" ? "party" : "customer"}</option>
            {parties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {partyId === NEW_PARTY && (
            <div className="mt-2 grid gap-3 rounded-lg border border-dashed border-[#c08a24] bg-[#fffaf0] p-3 sm:grid-cols-3">
              <label className="label">
                {kind === "purchase" ? "Party name" : "Customer name"} *
                <input name="new_party_name" className="input mt-1" required maxLength={120} autoFocus={!prefill} defaultValue={prefill?.new_party_name ?? ""} placeholder={kind === "purchase" ? "e.g. Abhishek Trading Co" : "e.g. Om Shanti Traders"} />
              </label>
              <label className="label">
                Phone
                <input name="new_party_phone" className="input mt-1" inputMode="tel" maxLength={20} />
              </label>
              <label className="label">
                GSTIN
                <input name="new_party_gstin" className="input mt-1" maxLength={15} />
              </label>
              <p className="text-[12px] text-slate-500 sm:col-span-3">
                Saved to the party list with the order. If the name is already in the list, that party is used instead of adding it twice.
              </p>
            </div>
          )}
        </div>
        {brokers && (
          <div>
            <label className="label" htmlFor="broker_id">Broker</label>
            <select id="broker_id" name="broker_id" className="input" defaultValue={t.broker_id ?? ""}>
              <option value="">No broker</option>
              {brokers.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div>
          <label className="label" htmlFor="order_date">Order date</label>
          <input id="order_date" name="order_date" type="date" className="input" defaultValue={t.order_date ?? ""} />
        </div>
        <div>
          <label className="label" htmlFor="due">{kind === "purchase" ? "Expected by" : "Required by"}</label>
          <input id="due" name="due" type="date" className="input" defaultValue={t.due ?? ""} />
        </div>
      </div>

      <div>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="text-sm font-semibold">Order lines</h3>
          <button type="button" className="btn-secondary py-1" onClick={() => setLines((ls) => [...ls, blank()])}>
            <Plus className="size-4" /> Add line
          </button>
        </div>
        <div className="overflow-x-auto rounded-lg border border-slate-200">
          <table className="table">
            <thead>
              <tr>
                <th>#</th>
                <th>Variety *</th>
                <th>Quantity (q) *</th>
                <th>Rate (₹ / quintal)</th>
                <th className="num">Value (₹)</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i}>
                  <td className="text-slate-500">{i + 1}</td>
                  <td>
                    <VarietyPicker varieties={varieties} value={l} defaultCategory={kind === "purchase" ? "paddy" : "rice"} label={`line ${i + 1}`} onChange={(v) => update(i, v)} />
                  </td>
                  <td className="min-w-[14rem]">
                    {kind === "purchase" && (
                      <div className="mb-1 flex gap-3 text-[12px]" role="radiogroup" aria-label={`Booked by, line ${i + 1}`}>
                        {(["weight", "vehicle"] as const).map((by) => (
                          <label key={by} className="flex items-center gap-1">
                            <input type="radio" checked={l.by === by} onChange={() => update(i, { by })} className="accent-[#1f6b32]" />
                            {by === "weight" ? "By weight" : "By vehicle"}
                          </label>
                        ))}
                      </div>
                    )}
                    {l.by === "vehicle" ? (
                      <div className="grid grid-cols-[4rem_1fr] gap-1">
                        <input className="input" aria-label={`Number of vehicles line ${i + 1}`} type="number" min="1" step="1" placeholder="No." value={l.vehicle_count} onChange={(e) => update(i, { vehicle_count: e.target.value })} required />
                        <select className="input" aria-label={`Vehicle type line ${i + 1}`} value={l.vehicle_type} onChange={(e) => pickVehicle(i, e.target.value)} required>
                          <option value="">Vehicle…</option>
                          {VEHICLES.map((v) => (
                            <option key={v.key} value={v.key}>
                              {v.label} ({v.range})
                            </option>
                          ))}
                        </select>
                        <label className="col-span-2 flex flex-wrap items-center gap-x-1 text-[12px] text-slate-500">
                          Estimate
                          <input className="input w-20 py-1" aria-label={`Estimated quintals per vehicle line ${i + 1}`} type="number" min="0.01" step="0.01" value={l.q_per_vehicle} onChange={(e) => update(i, { q_per_vehicle: e.target.value })} required />
                          <span className="whitespace-nowrap">
                            q each = <b className="text-slate-800">{lineQ(l).toFixed(2)} q</b>
                          </span>
                        </label>
                      </div>
                    ) : (
                      <input className="input" aria-label={`Quantity line ${i + 1}`} type="number" min="0.01" step="0.01" value={l.ordered_q} onChange={(e) => update(i, { ordered_q: e.target.value })} required />
                    )}
                  </td>
                  <td>
                    <input className="input" aria-label={`Rate line ${i + 1}`} type="number" min="0" step="0.01" value={l.rate_per_qtl} onChange={(e) => update(i, { rate_per_qtl: e.target.value })} />
                  </td>
                  <td className="num">{(lineQ(l) * (Number(l.rate_per_qtl) || 0)).toLocaleString("en-IN", { maximumFractionDigits: 0 })}</td>
                  <td>
                    {lines.length > 1 && (
                      <button type="button" className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label={`Remove line ${i + 1}`} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>
                        <Trash2 className="size-4" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              <tr className="bg-slate-50 font-semibold">
                <td colSpan={2}>Total</td>
                <td>{totalQ.toFixed(2)} q</td>
                <td />
                <td className="num">₹ {value.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</td>
                <td />
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      {kind === "sales" && (
        <fieldset className="rounded-lg border border-slate-200 p-4">
          <legend className="px-1 text-sm font-semibold">Sauda terms</legend>
          <div className="grid gap-3 sm:grid-cols-4">
            <Term name="for_place" label="F.O.R (delivery place)" placeholder="e.g. Gharunda" v={t.for_place} wide />
            <Term name="billing_name" label="Billing name" placeholder="e.g. Suryansh Enterprise" v={t.billing_name} wide />
            <Term name="packing_kg" label="Packing (kg / bag)" type="number" step="0.01" placeholder="50" v={t.packing_kg} />
            <Term name="loading_from" label="Loading from" type="date" v={t.loading_from} />
            <Term name="cd_pct" label="CD %" type="number" step="0.01" placeholder="1" v={t.cd_pct} />
            <Term name="cd_days" label="CD on day (from unload)" type="number" step="1" placeholder="12" v={t.cd_days} />
            <Term name="brokerage_pct" label="Brokerage %" type="number" step="0.01" placeholder="1" v={t.brokerage_pct} />
            <Term name="moisture_max_pct" label="Moisture under (%)" type="number" step="0.01" placeholder="13" v={t.moisture_max_pct} />
            <Term name="daane_g" label="Daane (g)" type="number" step="0.01" placeholder="300" v={t.daane_g} />
            <Term name="kett" label="Kett" type="number" step="0.01" placeholder="32" v={t.kett} />
            <Term name="grain_length_mm" label="Length (mm)" type="number" step="0.01" placeholder="6.80" v={t.grain_length_mm} />
          </div>
        </fieldset>
      )}

      <div>
        <label className="label" htmlFor="notes">{kind === "purchase" ? "Remark (conditions: moisture limit, CD…)" : "Notes / terms"}</label>
        <textarea id="notes" name="notes" rows={2} className="input" defaultValue={t.notes ?? ""} />
      </div>
      <div className="flex justify-end">
        <button className="btn-primary">{initial ? "Save changes" : `Create ${kind === "purchase" ? "purchase" : "sales"} order`}</button>
      </div>
    </form>
  );
}

function Term({ name, label, v, type = "text", step, placeholder, wide }: { name: string; label: string; v?: string | number | null; type?: string; step?: string; placeholder?: string; wide?: boolean }) {
  return (
    <label className={`label ${wide ? "sm:col-span-2" : ""}`}>
      {label}
      <input name={name} type={type} step={step} min={type === "number" ? "0" : undefined} className="input mt-1" placeholder={placeholder} defaultValue={v ?? ""} />
    </label>
  );
}
