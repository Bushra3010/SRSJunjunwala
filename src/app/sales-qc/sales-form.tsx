"use client";

import { useMemo, useState } from "react";
import { useFormStatus } from "react-dom";

export type Sauda = {
  so_line_id: string;
  so_no: string;
  label: string;
  customer: string;
  broker: string | null;
  variety_id: string;
  variety: string;
  remaining_kg: number | null;
};
type Opt = { id: string; name: string };

export type SalesInitial = {
  so_line_id: string;
  variety_id: string;
  location_id: string;
  driver_name: string;
  driver_phone: string;
  border: string;
  bags: string;
  bag_weight_kg: string;
  moisture_pct: string;
  broken_pct: string;
  kett_value: string;
  length_mm: string;
  /** Typed in quintals; posted as kilograms. */
  loading_weight_q: string;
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
        {pending ? "Saving…" : "Save sales entry"}
      </button>
    </div>
  );
}

const big = "input min-h-12 text-[16px]";
const qtl = (kg: number) => (kg / 100).toFixed(2);

export function SalesForm({
  id,
  initial,
  saudas,
  locations,
  varieties,
  ticketNetKg,
  action,
}: {
  id: string;
  initial: SalesInitial;
  saudas: Sauda[];
  locations: Opt[];
  varieties: Opt[];
  ticketNetKg: number | null;
  action: (fd: FormData) => Promise<void>;
}) {
  const [f, setF] = useState(initial);
  const set = (patch: Partial<SalesInitial>) => setF((x) => ({ ...x, ...patch }));
  const sauda = saudas.find((s) => s.so_line_id === f.so_line_id);

  const bagsKg = useMemo(() => (Number(f.bags) || 0) * (Number(f.bag_weight_kg) || 0), [f.bags, f.bag_weight_kg]);
  const loadedQ = Number(f.loading_weight_q) || 0;
  const loaded = Math.round(loadedQ * 10000) / 100; // kg, what the server stores
  const variance = ticketNetKg && loaded ? Math.round(((loaded - ticketNetKg) / ticketNetKg) * 10000) / 100 : null;

  return (
    <form action={action} className="space-y-6">
      <input type="hidden" name="id" value={id} />

      <Section n="01" title="Sauda (sales order)">
        <div className="space-y-3 rounded-2xl bg-white p-4 shadow-sm">
          <label className="block text-[13px] font-bold">
            SO number
            <select name="so_line_id" className={`${big} mt-1`} value={f.so_line_id} onChange={(e) => set({ so_line_id: e.target.value })}>
              <option value="">Not known yet</option>
              {saudas.map((s) => (
                <option key={s.so_line_id} value={s.so_line_id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          {sauda ? (
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 rounded-xl bg-[#f6f7fa] p-3 text-[14px]">
              <dt className="text-[#475569]">Party</dt>
              <dd className="text-right font-bold">{sauda.customer}</dd>
              <dt className="text-[#475569]">Broker</dt>
              <dd className="text-right font-bold">{sauda.broker ?? "—"}</dd>
              <dt className="text-[#475569]">Variety</dt>
              <dd className="text-right font-bold">{sauda.variety}</dd>
              {sauda.remaining_kg != null && (
                <>
                  <dt className="text-[#475569]">Still to dispatch</dt>
                  <dd className="text-right font-bold tabular-nums">{qtl(sauda.remaining_kg)} q</dd>
                </>
              )}
            </dl>
          ) : (
            <>
              <label className="block text-[13px] font-bold">
                Variety being loaded *
                <select name="variety_id" className={`${big} mt-1`} value={f.variety_id} onChange={(e) => set({ variety_id: e.target.value })}>
                  <option value="">Choose variety</option>
                  {varieties.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                    </option>
                  ))}
                </select>
              </label>
              <p className="text-[13px] text-[#475569]">The SO can be assigned later. The entry is posted after the accountant approves it.</p>
            </>
          )}
        </div>
      </Section>

      <Section n="02" title="Driver and route">
        <div className="grid gap-3 rounded-2xl bg-white p-4 shadow-sm sm:grid-cols-2">
          <label className="block text-[13px] font-bold">
            Driver name
            <input name="driver_name" className={`${big} mt-1`} value={f.driver_name} onChange={(e) => set({ driver_name: e.target.value })} />
          </label>
          <label className="block text-[13px] font-bold">
            Driver number *
            <input
              name="driver_phone"
              type="tel"
              inputMode="tel"
              placeholder="10-digit mobile"
              className={`${big} mt-1`}
              value={f.driver_phone}
              onChange={(e) => set({ driver_phone: e.target.value })}
            />
          </label>
          <label className="block text-[13px] font-bold sm:col-span-2">
            Border
            <input name="border" className={`${big} mt-1`} placeholder="Checkpost the lorry leaves by" value={f.border} onChange={(e) => set({ border: e.target.value })} />
          </label>
        </div>
      </Section>

      <Section n="03" title="Actual readings">
        <div className="grid grid-cols-2 gap-3 rounded-2xl bg-white p-4 shadow-sm">
          {([
            ["moisture_pct", "Actual moisture", "%", "0.1", "60"],
            ["broken_pct", "Actual broken", "%", "0.1", "100"],
            ["kett_value", "Actual kett", "", "0.1", ""],
            ["length_mm", "Actual length", "mm", "0.01", ""],
          ] as const).map(([name, label, unit, step, max]) => (
            <label key={name} className="block text-[13px] font-bold">
              {label} {unit && <span className="text-[#475569]">({unit})</span>}
              <input
                name={name}
                type="number"
                inputMode="decimal"
                min="0"
                step={step}
                {...(max ? { max } : {})}
                className={`${big} mt-1 font-bold tabular-nums`}
                value={f[name]}
                onChange={(e) => set({ [name]: e.target.value } as Partial<SalesInitial>)}
              />
            </label>
          ))}
        </div>
      </Section>

      <Section n="04" title="Loading">
        <div className="space-y-3 rounded-2xl bg-white p-4 shadow-sm">
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-[13px] font-bold">
              Number of bags *
              <input name="bags" type="number" inputMode="numeric" min="1" step="1" className={`${big} mt-1 font-bold`} value={f.bags} onChange={(e) => set({ bags: e.target.value })} />
            </label>
            <label className="block text-[13px] font-bold">
              Weight per bag (kg) *
              <input
                name="bag_weight_kg"
                type="number"
                inputMode="decimal"
                min="0.01"
                step="0.01"
                className={`${big} mt-1 font-bold`}
                value={f.bag_weight_kg}
                onChange={(e) => set({ bag_weight_kg: e.target.value })}
              />
            </label>
          </div>
          {bagsKg > 0 && (
            <p className="rounded-xl bg-[#f6f7fa] p-3 text-[13px] font-semibold text-[#334155]">
              Bags come to <span className="tabular-nums">{qtl(bagsKg)} q</span>
            </p>
          )}
          <label className="block text-[13px] font-bold">
            Loading weight (q) *
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              className={`${big} mt-1 font-bold tabular-nums`}
              value={f.loading_weight_q}
              onChange={(e) => set({ loading_weight_q: e.target.value })}
            />
          </label>
          {/* The action and the database work in kilograms. */}
          <input type="hidden" name="loading_weight_kg" value={f.loading_weight_q.trim() === "" ? "" : loaded} />
          <p className="text-[13px] text-[#475569]">
            What was actually loaded. It is kept separate from the weighbridge net
            {ticketNetKg ? ` (${qtl(ticketNetKg)} q)` : ""} and never replaces it.
          </p>
          {variance != null && (
            <p className={`text-[14px] font-semibold ${Math.abs(variance) > 1 ? "text-[#a11a1a]" : "text-[#14632f]"}`}>
              {variance === 0 ? "Same as the weighbridge net" : `${variance > 0 ? "+" : ""}${variance}% against the weighbridge net`}
            </p>
          )}
          <label className="block text-[13px] font-bold">
            Loading point *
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
          <dt className="text-[#b9c6dc]">Sauda</dt>
          <dd className="text-right font-bold">{sauda?.so_no ?? "—"}</dd>
          <dt className="text-[#b9c6dc]">Party</dt>
          <dd className="text-right font-bold">{sauda?.customer ?? "—"}</dd>
          <dt className="text-[#b9c6dc]">Variety</dt>
          <dd className="text-right font-bold">{sauda?.variety ?? varieties.find((v) => v.id === f.variety_id)?.name ?? "—"}</dd>
          <dt className="text-[#b9c6dc]">Bags</dt>
          <dd className="text-right font-bold tabular-nums">{f.bags || "—"}</dd>
          <dt className="text-[#b9c6dc]">Loading weight</dt>
          <dd className="text-right font-bold tabular-nums">{loaded ? `${qtl(loaded)} q` : "—"}</dd>
        </dl>
      </div>

      <SaveButtons />
    </form>
  );
}
