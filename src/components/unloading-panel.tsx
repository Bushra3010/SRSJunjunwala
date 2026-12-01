import Link from "next/link";
import { PackageCheck, Scale, Truck, Warehouse } from "lucide-react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { Card, Empty } from "@/components/ui";

type Cell = { location: string; variety: string; kg: number };
type Data = {
  trucks_weighed: { today: number; total: number };
  trucks_unloaded: { today: number; total: number };
  net_unloaded_kg: { today: number; total: number };
  unloaded_by_location: { location: string; variety: string; today_kg: number; total_kg: number }[];
  unloading_area: Cell[];
};

// Everyone at the plant reads weights in quintals (1 q = 100 kg).
const q = (kg: number) => (Number(kg) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Location rows × variety columns, with row and column totals (quintals). */
function Pivot({ cells, empty }: { cells: Cell[]; empty: string }) {
  if (!cells.length) return <Empty>{empty}</Empty>;
  const locations = [...new Set(cells.map((c) => c.location))].sort();
  const varieties = [...new Set(cells.map((c) => c.variety))].sort();
  const at = (l: string, v: string) => cells.filter((c) => c.location === l && c.variety === v).reduce((a, c) => a + Number(c.kg), 0);
  const rowTotal = (l: string) => cells.filter((c) => c.location === l).reduce((a, c) => a + Number(c.kg), 0);
  const colTotal = (v: string) => cells.filter((c) => c.variety === v).reduce((a, c) => a + Number(c.kg), 0);
  const all = cells.reduce((a, c) => a + Number(c.kg), 0);
  return (
    <div className="overflow-x-auto">
      <table className="table">
        <thead>
          <tr>
            <th>Location</th>
            {varieties.map((v) => (
              <th key={v} className="num">
                {v}
              </th>
            ))}
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {locations.map((l) => (
            <tr key={l}>
              <td className="font-semibold text-ink">{l}</td>
              {varieties.map((v) => {
                const kg = at(l, v);
                return (
                  <td key={v} className="num">
                    {kg ? q(kg) : <span className="text-muted">—</span>}
                  </td>
                );
              })}
              <td className="num font-bold text-ink">{q(rowTotal(l))}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="font-bold text-ink">
            <td>Total</td>
            {varieties.map((v) => (
              <td key={v} className="num">
                {q(colTotal(v))}
              </td>
            ))}
            <td className="num">{q(all)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function Stat({ icon: Icon, color, label, today, total, unit }: { icon: typeof Truck; color: string; label: string; today: string; total: string; unit?: string }) {
  return (
    <div className="card flex items-start gap-3 p-4">
      <span className="grid size-10 shrink-0 place-items-center rounded-lg text-white" style={{ background: color }}>
        <Icon className="size-5" />
      </span>
      <div className="min-w-0">
        <p className="text-[12px] font-semibold text-muted">{label}</p>
        <p className="text-[22px] font-extrabold tabular-nums text-ink">
          {today}
          {unit && <span className="ml-1 text-[13px] font-semibold text-muted">{unit}</span>}
          <span className="ml-1.5 text-[12px] font-semibold text-muted">today</span>
        </p>
        <p className="text-[13px] text-muted">
          Total <b className="tabular-nums text-ink">{total}</b>
          {unit ? ` ${unit}` : ""}
        </p>
      </div>
    </div>
  );
}

/**
 * Purchase side of the dashboard: trucks weighed and unloaded, net weight unloaded by
 * location and variety (today or in total), and the paddy lying in the unloading area now.
 */
export async function UnloadingPanel({ supabase, view, hrefFor }: { supabase: SupabaseClient; view: "today" | "total"; hrefFor: (v: "today" | "total") => string }) {
  const { data, error } = await supabase.rpc("unloading_dashboard");
  if (error || !data) return null;
  const d = data as Data;
  const unloaded = d.unloaded_by_location.map((r) => ({ location: r.location, variety: r.variety, kg: Number(view === "today" ? r.today_kg : r.total_kg) })).filter((c) => c.kg > 0);
  const areaKg = d.unloading_area.reduce((a, c) => a + Number(c.kg), 0);

  return (
    <section className="mb-6 space-y-5">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat icon={Scale} color="#c08a24" label="Purchase trucks weighed" today={String(d.trucks_weighed.today)} total={d.trucks_weighed.total.toLocaleString("en-IN")} />
        <Stat icon={Truck} color="#3e6fc0" label="Trucks unloaded (QC posted)" today={String(d.trucks_unloaded.today)} total={d.trucks_unloaded.total.toLocaleString("en-IN")} />
        <Stat icon={PackageCheck} color="#2f7d4a" label="Net weight unloaded" today={q(d.net_unloaded_kg.today)} total={q(d.net_unloaded_kg.total)} unit="q" />
        <div className="card flex items-start gap-3 p-4">
          <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-[#7b5e2a] text-white">
            <Warehouse className="size-5" />
          </span>
          <div>
            <p className="text-[12px] font-semibold text-muted">Paddy in unloading area (now)</p>
            <p className="text-[22px] font-extrabold tabular-nums text-ink">
              {q(areaKg)}
              <span className="ml-1 text-[13px] font-semibold text-muted">q</span>
            </p>
            <p className="text-[13px] text-muted">Yard and raw-store godowns</p>
          </div>
        </div>
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card
          title="Net weight unloaded · location × variety (q)"
          actions={
            <span className="flex gap-1 rounded-lg bg-canvas p-0.5 text-[12px] font-bold">
              {(["today", "total"] as const).map((v) => (
                <Link key={v} href={hrefFor(v)} className={`rounded-md px-2.5 py-1 ${view === v ? "bg-white text-ink shadow-sm" : "text-muted"}`}>
                  {v === "today" ? "Today" : "Total"}
                </Link>
              ))}
            </span>
          }
        >
          <Pivot cells={unloaded} empty={view === "today" ? "No truck unloaded today yet." : "No truck unloaded yet."} />
        </Card>
        <Card title="Paddy in unloading area now · location × variety (q)">
          <Pivot cells={d.unloading_area} empty="No paddy in the unloading area." />
        </Card>
      </div>
    </section>
  );
}
