"use client";

import { useMemo, useState } from "react";
import { useFormStatus } from "react-dom";
import { moistureDeductionPct, type MoistureParams } from "@/lib/slips";

type Opt = { id: string; name: string };

export type PurchaseInitial = {
  location_id: string;
  variety_id: string;
  po_line_id: string;
  moisture_pct: string;
  bag_status: "received" | "returned";
  passed: string;
  rejected: string;
  claim_details: string;
  claim_basis: "per_qtl" | "per_qtl_bags" | "total";
  /** Bags the claim is on, for "per quintal on some bags". */
  claim_bags: string;
  claim_amount: string;
  notes: string;
};

function Section({ n, title, children }: { n: string; title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="text-[16px] font-extrabold text-[#0f1f3d]">
        <span className="mr-1.5 text-[#c08a24]">{n}.</span>
        {title}
      </h2>
      {children}
    </section>
  );
}

function SaveButtons() {
  const { pending } = useFormStatus();
  return (
    <div className="grid grid-cols-[1fr_2fr] gap-2">
      <button name="intent" value="draft" disabled={pending} className="min-h-12 rounded-xl border-2 border-[#d7dde8] bg-white text-[15px] font-bold text-[#13284b] disabled:opacity-50">
        Save draft
      </button>
      <button name="intent" value="submit" disabled={pending} className="min-h-12 rounded-xl bg-[#22813d] text-[16px] font-extrabold text-white shadow-sm disabled:bg-[#cbd2dc]">
        {pending ? "Saving…" : "Save QC entry"}
      </button>
    </div>
  );
}

const big = "input min-h-12 text-[16px]";

export function PurchaseForm({
  id,
  initial,
  locations,
  varieties,
  moisture,
  saudaVariety,
  action,
}: {
  id: string;
  initial: PurchaseInitial;
  locations: Opt[];
  varieties: Opt[];
  moisture: MoistureParams;
  /** Variety of the sauda on the truck; another variety found by QC is not put on that PO. */
  saudaVariety?: string;
  action: (fd: FormData) => Promise<void>;
}) {
  const [f, setF] = useState(initial);
  const set = (patch: Partial<PurchaseInitial>) => setF((x) => ({ ...x, ...patch }));
  const ded = useMemo(() => moistureDeductionPct(f.moisture_pct === "" ? null : Number(f.moisture_pct), moisture), [f.moisture_pct, moisture]);
  const passed = Number(f.passed) || 0;
  const rejected = Number(f.rejected) || 0;
  const total = passed + rejected;
  const perQ = f.claim_basis !== "total";
  const onBags = f.claim_basis === "per_qtl_bags";
  const claimBags = Number(f.claim_bags) || 0;

  return (
    <form action={action} className="space-y-6">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="bag_status" value={f.bag_status} />
      <input type="hidden" name="po_line_id" value={saudaVariety && f.variety_id !== saudaVariety ? "" : f.po_line_id} />
      <input type="hidden" name="claim_basis" value={f.claim_basis} />

      <Section n="01" title="Variety">
        <div className="rounded-2xl bg-white p-4 shadow-sm">
          <label className="block text-[13px] font-bold">
            Variety *
            <select name="variety_id" className={`${big} mt-1`} value={f.variety_id} onChange={(e) => set({ variety_id: e.target.value })}>
              <option value="">Choose variety</option>
              {varieties.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <p className="mt-2 text-[13px] text-[#475569]">The sauda, party and broker are entered by the weighbridge operator.</p>
        </div>
      </Section>

      <Section n="02" title="Moisture">
        <div className="rounded-2xl bg-white p-4 shadow-sm">
          <label className="block text-[13px] font-bold" htmlFor="moisture_pct">
            Moisture percentage *
          </label>
          <div className="mt-1 flex items-center gap-2">
            <input
              id="moisture_pct"
              name="moisture_pct"
              type="number"
              inputMode="decimal"
              step="0.1"
              min="0"
              max="60"
              placeholder="00.0"
              className={`${big} text-[22px] font-bold tabular-nums`}
              value={f.moisture_pct}
              onChange={(e) => set({ moisture_pct: e.target.value })}
            />
            <span className="text-[22px] font-bold text-[#475569]">%</span>
          </div>
          <p className={`mt-2 text-[14px] font-semibold ${ded > 0 ? "text-[#a11a1a]" : "text-[#14632f]"}`}>
            {f.moisture_pct === "" ? `Pass up to ${moisture.passPct}%` : ded > 0 ? `Deduction ${ded}% of amount` : "Pass — no deduction"}
          </p>
          <p className="mt-1 text-[13px] text-[#475569]">A moisture deduction comes off the slip amount only. It never changes the weighbridge net weight.</p>
        </div>
      </Section>

      <Section n="03" title="Bags">
        <div className="space-y-3 rounded-2xl bg-white p-4 shadow-sm">
          <p className="text-[12px] font-bold tracking-wide text-[#475569] uppercase">Bag status</p>
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-[#eef1f6] p-1" role="radiogroup" aria-label="Bag status">
            {(["received", "returned"] as const).map((b) => (
              <button
                key={b}
                type="button"
                role="radio"
                aria-checked={f.bag_status === b}
                onClick={() => set({ bag_status: b })}
                className={`min-h-12 rounded-lg text-[15px] font-extrabold capitalize ${f.bag_status === b ? "bg-[#13284b] text-white shadow" : "text-[#13284b]"}`}
              >
                {b}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="block rounded-xl border-2 border-[#bfe3cb] p-3 text-[13px] font-bold text-[#14632f]">
              Accepted bags
              <input name="passed" type="number" inputMode="numeric" min="0" step="1" className={`${big} mt-1 font-bold`} value={f.passed} onChange={(e) => set({ passed: e.target.value })} />
            </label>
            <label className="block rounded-xl border-2 border-[#f3b4b7] p-3 text-[13px] font-bold text-[#a11a1a]">
              Rejected bags
              <input name="rejected" type="number" inputMode="numeric" min="0" step="1" className={`${big} mt-1 font-bold`} value={f.rejected} onChange={(e) => set({ rejected: e.target.value })} />
            </label>
          </div>
          <p className="rounded-xl bg-[#f6f7fa] p-3 text-[13px] font-semibold text-[#334155]">
            Total bags on the truck <span className="tabular-nums">{total}</span>
            {total > 0 && (
              <span className="font-normal text-[#475569]">
                {" "}
                = {passed} accepted + {rejected} rejected
              </span>
            )}
          </p>
        </div>
      </Section>

      <Section n="04" title="Additional claim">
        <div className="space-y-3 rounded-2xl bg-white p-4 shadow-sm">
          <p className="text-[12px] font-bold tracking-wide text-[#475569] uppercase">Deduct as</p>
          <div className="grid grid-cols-3 gap-1 rounded-xl bg-[#eef1f6] p-1" role="radiogroup" aria-label="Claim deducted as">
            {(
              [
                ["per_qtl", "₹ / q, full truck"],
                ["per_qtl_bags", "₹ / q, some bags"],
                ["total", "₹ total amount"],
              ] as const
            ).map(([b, label]) => (
              <button
                key={b}
                type="button"
                role="radio"
                aria-checked={f.claim_basis === b}
                onClick={() => set({ claim_basis: b })}
                className={`min-h-12 rounded-lg px-1 text-[13px] leading-tight font-extrabold ${f.claim_basis === b ? "bg-[#13284b] text-white shadow" : "text-[#13284b]"}`}
              >
                {label}
              </button>
            ))}
          </div>
          {onBags && (
            <label className="block text-[13px] font-bold">
              Bags the claim is on
              <input
                name="claim_bags"
                type="number"
                inputMode="numeric"
                min="0"
                step="1"
                placeholder="e.g. 40"
                className={`${big} mt-1`}
                value={f.claim_bags}
                onChange={(e) => set({ claim_bags: e.target.value })}
              />
            </label>
          )}
          <label className="block text-[13px] font-bold">
            {perQ ? "Deduction per quintal (₹/q)" : "Total deduction (₹)"}
            <input
              name="claim_amount"
              type="number"
              inputMode="decimal"
              min="0"
              step={perQ ? "0.01" : "1"}
              placeholder={perQ ? "e.g. 200" : "e.g. 5000"}
              className={`${big} mt-1`}
              value={f.claim_amount}
              onChange={(e) => set({ claim_amount: e.target.value })}
            />
          </label>
          <label className="block text-[13px] font-bold">
            Reason / remarks
            <textarea
              name="claim_details"
              rows={2}
              className="input mt-1 text-[15px]"
              placeholder="e.g. Discolour, 20q × 30 paper & palledari"
              value={f.claim_details}
              onChange={(e) => set({ claim_details: e.target.value })}
            />
          </label>
          {onBags && claimBags > passed && <p className="text-[13px] font-semibold text-[#a11a1a]">Only {passed} bags are accepted.</p>}
          {Number(f.claim_amount) > 0 && (
            <p className="text-[13px] font-semibold text-[#a11a1a]">
              {onBags
                ? `₹${Number(f.claim_amount).toLocaleString("en-IN")} per quintal on ${claimBags} bags, at the truck's average bag weight (net weight ÷ ${passed || "accepted"} bags)`
                : perQ
                  ? `₹${Number(f.claim_amount).toLocaleString("en-IN")} per quintal of net weight comes off the slip`
                  : `₹${Number(f.claim_amount).toLocaleString("en-IN")} comes off the slip`}
              {f.claim_details.trim() ? ` · ${f.claim_details.trim()}` : ""}
            </p>
          )}
        </div>
      </Section>

      <Section n="05" title="Location">
        <div className="space-y-3 rounded-2xl bg-white p-4 shadow-sm">
          <label className="block text-[13px] font-bold">
            Unloading location (godown) *
            <select name="location_id" className={`${big} mt-1`} value={f.location_id} onChange={(e) => set({ location_id: e.target.value })}>
              <option value="">Choose location</option>
              {locations.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-[13px] font-bold">
            Remarks
            <input name="notes" className={`${big} mt-1`} placeholder="Optional" value={f.notes} onChange={(e) => set({ notes: e.target.value })} />
          </label>
        </div>
      </Section>

      <div className="rounded-2xl bg-[#13284b] p-4 text-white shadow-sm">
        <p className="mb-2 text-[12px] font-bold tracking-wide text-[#b9c6dc] uppercase">Entry summary</p>
        <dl className="grid grid-cols-2 gap-y-1.5 text-[14px]">
          <dt className="text-[#b9c6dc]">Bag status</dt>
          <dd className="text-right font-bold capitalize">{f.bag_status}</dd>
          <dt className="text-[#b9c6dc]">Total bags on the truck</dt>
          <dd className="text-right font-bold tabular-nums">{total}</dd>
          <dt className="text-[#b9c6dc]">Rejected bags</dt>
          <dd className="text-right font-bold tabular-nums">{rejected}</dd>
          <dt className="text-[#b9c6dc]">Moisture</dt>
          <dd className="text-right font-bold tabular-nums">{f.moisture_pct === "" ? "—" : `${f.moisture_pct}%`}</dd>
          {Number(f.claim_amount) > 0 && (
            <>
              <dt className="text-[#b9c6dc]">Claim</dt>
              <dd className="text-right font-bold tabular-nums">
                ₹{Number(f.claim_amount).toLocaleString("en-IN")}
                {perQ ? " / q" : ""}
                {onBags ? ` on ${claimBags} bags` : ""}
              </dd>
            </>
          )}
        </dl>
      </div>

      <SaveButtons />
    </form>
  );
}
