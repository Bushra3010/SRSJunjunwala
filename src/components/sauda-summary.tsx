import Link from "next/link";
import type { SupabaseClient } from "@supabase/supabase-js";
import { Card, RangeChip } from "@/components/ui";
import { date } from "@/lib/format";

const KIND: Record<string, string> = { pickup: "Pickup", trali: "Trali", trala: "Trala", truck: "Truck" };

type Row = {
  poId: string;
  poNo: string;
  date: string;
  broker: string;
  party: string;
  q: number;
  rate: number | null;
  booked: string;
  came: string;
  remark: string;
};

/** All saudas of a broker together (A to Z, without a broker last); the newest first within a broker. */
const byBroker = (a: Row, b: Row) => Number(a.broker === "—") - Number(b.broker === "—") || a.broker.localeCompare(b.broker, "en", { sensitivity: "base" });

/**
 * Open purchase saudas, one table per variety, in the client's sauda sheet format:
 * S.No, date, broker, quintals, rate, party, and vehicles (booked, and how many have come).
 */
export async function SaudaSummary({ supabase }: { supabase: SupabaseClient }) {
  const { data: pos } = await supabase
    .from("purchase_orders")
    .select("id, po_no, order_date, notes, parties(name), brokers(name), po_lines(id, variety_id, ordered_kg, rate_per_qtl, vehicle_type, vehicle_count, varieties(name))")
    .eq("status", "open")
    .order("order_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(200);
  type L = { id: string; ordered_kg: number; rate_per_qtl: number | null; vehicle_type: string | null; vehicle_count: number | null; varieties: { name: string } | null };
  type P = { id: string; po_no: string; order_date: string; notes: string | null; parties: { name: string } | null; brokers: { name: string } | null; po_lines: L[] };
  const list = (pos ?? []) as unknown as P[];
  const lineIds = list.flatMap((p) => p.po_lines.map((l) => l.id));

  // Trucks that have come against each PO line (any weighbridge ticket linked to it).
  const came = new Map<string, Map<string, number>>();
  if (lineIds.length) {
    const ids = lineIds.join(",");
    const { data: tickets } = await supabase
      .from("weighbridge_tickets")
      .select("po_line_id, po_line_ids, vehicle_type, status")
      .or(`po_line_id.in.(${ids}),po_line_ids.ov.{${ids}}`)
      .neq("status", "duplicate");
    for (const t of tickets ?? []) {
      const lines = new Set<string>([...(t.po_line_ids ?? []), ...(t.po_line_id ? [t.po_line_id] : [])]);
      for (const id of lines) {
        if (!lineIds.includes(id)) continue;
        const m = came.get(id) ?? new Map<string, number>();
        const kind = (t.vehicle_type as string | null)?.trim() || "Vehicle";
        m.set(kind, (m.get(kind) ?? 0) + 1);
        came.set(id, m);
      }
    }
  }

  const groups = new Map<string, Row[]>();
  for (const p of list) {
    for (const l of p.po_lines) {
      const variety = l.varieties?.name ?? "Paddy";
      const c = came.get(l.id);
      const rows = groups.get(variety) ?? [];
      rows.push({
        poId: p.id,
        poNo: p.po_no,
        date: p.order_date,
        broker: p.brokers?.name ?? "—",
        party: p.parties?.name ?? "—",
        q: Number(l.ordered_kg) / 100,
        rate: l.rate_per_qtl == null ? null : Number(l.rate_per_qtl),
        booked: l.vehicle_type && l.vehicle_count ? `${l.vehicle_count} ${KIND[l.vehicle_type] ?? l.vehicle_type}` : "",
        came: c ? [...c].map(([k, n]) => `${n} ${k}`).join(" / ") : "",
        remark: p.notes ?? "",
      });
      groups.set(variety, rows);
    }
  }

  for (const rows of groups.values()) rows.sort(byBroker);

  const today = new Date().toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "2-digit" }).replaceAll("/", "-");
  const th = "border border-slate-400 px-2 py-1 text-center font-bold";
  const td = "border border-slate-300 px-2 py-1 text-center";

  return (
    <Card vivid tone="#8a5a1c" title="Sauda summary (open purchase orders)" actions={<RangeChip>Click a broker or PO for its vehicles</RangeChip>} className="mb-6">
      {groups.size === 0 ? (
        <p className="p-5 text-sm text-muted">No open purchase orders.</p>
      ) : (
        <div className="space-y-6 overflow-x-auto p-4">
          {[...groups].map(([variety, rows]) => (
            <table key={variety} className="w-full min-w-[720px] border-collapse text-[13px] text-ink">
              <thead>
                <tr>
                  <th colSpan={9} className="border border-slate-400 py-2 text-center font-serif text-xl font-bold tracking-wide uppercase">
                    Sauda – {variety}
                  </th>
                </tr>
                <tr>
                  <th colSpan={4} className={th}>SRSO</th>
                  <th colSpan={5} className={th}>{today}</th>
                </tr>
                <tr className="bg-slate-50">
                  <th className={th}>S.NO.</th>
                  <th className={th}>DATE</th>
                  <th className={th}>BROKER</th>
                  <th className={th}>QTL</th>
                  <th className={th}>RATE</th>
                  <th className={th}>PARTY</th>
                  <th className={th}>VEHICLES</th>
                  <th className={th}>REMARK</th>
                  <th className={th}>PO</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={`${r.poId}-${i}`}>
                    <td className={td}>{i + 1}</td>
                    <td className={td}>{date(r.date)}</td>
                    <td className={`${td} font-semibold uppercase`}>
                      <Link href={`/purchase-orders/${r.poId}/sauda`} className="hover:text-accent hover:underline" title="Open this sauda: vehicles taken off it">
                        {r.broker}
                      </Link>
                    </td>
                    <td className={`${td} tabular-nums`}>{r.q.toLocaleString("en-IN", { maximumFractionDigits: 2 })}</td>
                    <td className={`${td} tabular-nums`}>{r.rate ?? "—"}</td>
                    <td className={`${td} uppercase`}>{r.party}</td>
                    <td className={td}>
                      {r.booked && <span className="block">{r.booked} booked</span>}
                      <span className={r.came ? "block font-semibold text-[#1f6b32]" : "block text-muted"}>{r.came ? `${r.came} came` : "none came yet"}</span>
                    </td>
                    <td className={`${td} max-w-56 text-left text-[12px] whitespace-pre-line`}>{r.remark}</td>
                    <td className={td}>
                      <Link href={`/purchase-orders/${r.poId}/sauda`} className="font-mono text-xs text-accent underline">
                        {r.poNo}
                      </Link>
                    </td>
                  </tr>
                ))}
                <tr>
                  <td colSpan={3} className={`${th} text-left`}>TOTAL</td>
                  <td className={`${th} underline tabular-nums`}>{rows.reduce((s, r) => s + r.q, 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}</td>
                  <td colSpan={5} className={th} />
                </tr>
              </tbody>
            </table>
          ))}
        </div>
      )}
    </Card>
  );
}

/**
 * Open sales saudas, one table per variety, in the same sauda sheet format as purchase:
 * S.No, date, broker, quintals, rate, party, and vehicles (how many have been loaded).
 */
export async function SalesSaudaSummary({ supabase }: { supabase: SupabaseClient }) {
  const { data: pos } = await supabase
    .from("sales_orders")
    .select("id, so_no, order_date, notes, parties(name), brokers(name), so_lines(id, variety_id, ordered_kg, rate_per_qtl, varieties(name))")
    .eq("status", "open")
    .order("order_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(200);
  type L = { id: string; ordered_kg: number; rate_per_qtl: number | null; varieties: { name: string } | null };
  type P = { id: string; so_no: string; order_date: string; notes: string | null; parties: { name: string } | null; brokers: { name: string } | null; so_lines: L[] };
  const list = (pos ?? []) as unknown as P[];
  const lineIds = list.flatMap((p) => p.so_lines.map((l) => l.id));

  // Trucks loaded against each SO line (any weighbridge ticket linked to it).
  const came = new Map<string, Map<string, number>>();
  if (lineIds.length) {
    const ids = lineIds.join(",");
    const { data: tickets } = await supabase
      .from("weighbridge_tickets")
      .select("so_line_id, vehicle_type, status")
      .in("so_line_id", lineIds)
      .neq("status", "duplicate");
    for (const t of tickets ?? []) {
      for (const id of [t.so_line_id as string]) {
        const m = came.get(id) ?? new Map<string, number>();
        const kind = (t.vehicle_type as string | null)?.trim() || "Vehicle";
        m.set(kind, (m.get(kind) ?? 0) + 1);
        came.set(id, m);
      }
    }
  }

  const groups = new Map<string, Row[]>();
  for (const p of list) {
    for (const l of p.so_lines) {
      const variety = l.varieties?.name ?? "Paddy";
      const c = came.get(l.id);
      const rows = groups.get(variety) ?? [];
      rows.push({
        poId: p.id,
        poNo: p.so_no,
        date: p.order_date,
        broker: p.brokers?.name ?? "—",
        party: p.parties?.name ?? "—",
        q: Number(l.ordered_kg) / 100,
        rate: l.rate_per_qtl == null ? null : Number(l.rate_per_qtl),
        booked: "",
        came: c ? [...c].map(([k, n]) => `${n} ${k}`).join(" / ") : "",
        remark: p.notes ?? "",
      });
      groups.set(variety, rows);
    }
  }

  for (const rows of groups.values()) rows.sort(byBroker);

  const today = new Date().toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "2-digit" }).replaceAll("/", "-");
  const th = "border border-slate-400 px-2 py-1 text-center font-bold";
  const td = "border border-slate-300 px-2 py-1 text-center";

  return (
    <Card vivid tone="#1f5f8b" title="Sauda summary (open sales orders)" actions={<RangeChip>Click a broker or SO for its vehicles</RangeChip>} className="mb-6">
      {groups.size === 0 ? (
        <p className="p-5 text-sm text-muted">No open sales orders.</p>
      ) : (
        <div className="space-y-6 overflow-x-auto p-4">
          {[...groups].map(([variety, rows]) => (
            <table key={variety} className="w-full min-w-[720px] border-collapse text-[13px] text-ink">
              <thead>
                <tr>
                  <th colSpan={9} className="border border-slate-400 py-2 text-center font-serif text-xl font-bold tracking-wide uppercase">
                    Sales sauda – {variety}
                  </th>
                </tr>
                <tr>
                  <th colSpan={4} className={th}>SRSO</th>
                  <th colSpan={5} className={th}>{today}</th>
                </tr>
                <tr className="bg-slate-50">
                  <th className={th}>S.NO.</th>
                  <th className={th}>DATE</th>
                  <th className={th}>BROKER</th>
                  <th className={th}>QTL</th>
                  <th className={th}>RATE</th>
                  <th className={th}>PARTY</th>
                  <th className={th}>VEHICLES</th>
                  <th className={th}>REMARK</th>
                  <th className={th}>SO</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={`${r.poId}-${i}`}>
                    <td className={td}>{i + 1}</td>
                    <td className={td}>{date(r.date)}</td>
                    <td className={`${td} font-semibold uppercase`}>
                      <Link href={`/sales-orders/${r.poId}/sauda`} className="hover:text-accent hover:underline" title="Open this sauda: vehicles taken off it">
                        {r.broker}
                      </Link>
                    </td>
                    <td className={`${td} tabular-nums`}>{r.q.toLocaleString("en-IN", { maximumFractionDigits: 2 })}</td>
                    <td className={`${td} tabular-nums`}>{r.rate ?? "—"}</td>
                    <td className={`${td} uppercase`}>{r.party}</td>
                    <td className={td}>
                      {r.booked && <span className="block">{r.booked} booked</span>}
                      <span className={r.came ? "block font-semibold text-[#1f6b32]" : "block text-muted"}>{r.came ? `${r.came} loaded` : "none loaded yet"}</span>
                    </td>
                    <td className={`${td} max-w-56 text-left text-[12px] whitespace-pre-line`}>{r.remark}</td>
                    <td className={td}>
                      <Link href={`/sales-orders/${r.poId}/sauda`} className="font-mono text-xs text-accent underline">
                        {r.poNo}
                      </Link>
                    </td>
                  </tr>
                ))}
                <tr>
                  <td colSpan={3} className={`${th} text-left`}>TOTAL</td>
                  <td className={`${th} underline tabular-nums`}>{rows.reduce((s, r) => s + r.q, 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}</td>
                  <td colSpan={5} className={th} />
                </tr>
              </tbody>
            </table>
          ))}
        </div>
      )}
    </Card>
  );
}
