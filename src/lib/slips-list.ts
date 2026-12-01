import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Filters on Purchase slips. Kept in the URL so the list, the review arrows and bulk actions agree. */
export type SlipFilters = {
  tab: string;
  q: string;
  from: string;
  to: string;
  variety: string;
  location: string;
};

const TABS = ["pending", "pocheck", "flagged", "draft", "final", "paid", "cancelled"];
const isDate = (s: string | undefined) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);

export function readFilters(sp: Record<string, string | undefined>): SlipFilters {
  return {
    tab: TABS.includes(sp.tab ?? "") ? sp.tab! : "all",
    q: (sp.q ?? "").trim(),
    from: isDate(sp.from) ? sp.from! : "",
    to: isDate(sp.to) ? sp.to! : "",
    variety: (sp.variety ?? "").trim(),
    location: /^[0-9a-f-]{36}$/.test(sp.location ?? "") ? sp.location! : "",
  };
}

/** Query string for these filters (empty values left out), with any changes applied. */
export function filterQs(f: SlipFilters, patch: Partial<SlipFilters> = {}) {
  const m = { ...f, ...patch };
  const p = new URLSearchParams();
  (Object.keys(m) as (keyof SlipFilters)[]).forEach((k) => {
    const v = m[k];
    if (v && !(k === "tab" && v === "all")) p.set(k, v);
  });
  return p.toString();
}

/**
 * Slips matching the filters, newest day first and by RST within a day.
 * "Khad pending" is draft slips with a later-entry deduction still open; "Flagged" is draft or
 * final slips that went over their PO by more than the allowance.
 */
export async function querySlips<T>(supabase: SupabaseClient, f: SlipFilters, select: string, limit = 500): Promise<T[]> {
  let query = supabase.from("purchase_slips").select(select).order("slip_date", { ascending: false }).order("rst", { ascending: true }).limit(limit);
  if (f.tab === "pending") query = query.eq("status", "draft");
  // Trucks on a vehicle PO whose PO deduction waits for the accountant.
  else if (f.tab === "pocheck") {
    const { data: ids } = await supabase.rpc("slips_awaiting_po_check");
    query = query.in("qc_id", ((ids ?? []) as string[]).length ? (ids as string[]) : ["00000000-0000-0000-0000-000000000000"]).neq("status", "cancelled");
  }
  // Over the PO by more than the allowance, still to be approved or paid.
  else if (f.tab === "flagged") query = query.eq("flagged", true).in("status", ["draft", "final"]);
  else if (f.tab !== "all") query = query.eq("status", f.tab);
  if (f.from) query = query.gte("slip_date", f.from);
  if (f.to) query = query.lte("slip_date", f.to);
  if (f.variety) query = query.ilike("variety", `%${f.variety.replace(/[%_,()]/g, "")}%`);
  if (f.location) query = query.eq("location_id", f.location);
  if (/^\d+$/.test(f.q)) query = query.eq("rst", Number(f.q));
  else if (f.q) {
    const s = f.q.replace(/[%,()]/g, "");
    query = query.or(`vehicle_no.ilike.%${s}%,slip_no.ilike.%${s}%`);
  }
  const { data } = await query;
  let rows = (data ?? []) as unknown as (T & { purchase_slip_lines?: { pending: boolean }[] })[];
  if (f.tab === "pending") rows = rows.filter((r) => (r.purchase_slip_lines ?? []).some((l) => l.pending));
  return rows as T[];
}
