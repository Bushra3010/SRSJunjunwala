import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Badge, Card, Empty, Flash, PageHeader } from "@/components/ui";
import { LabourNav, inr } from "@/components/labour-nav";
import { hasRole, requireModule } from "@/lib/auth";
import { LABOUR_APPROVERS, LABOUR_EDITORS } from "@/lib/roles";
import { todayIST } from "@/lib/format";
import { addExtraWork, approveDay, assignGangToAll, cancelEntry, confirmReady, saveEntry } from "./actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Daily register · Labour" };

type Entry = {
  id: string;
  entry_no: string;
  work_date: string;
  work_type_id: string | null;
  gang_id: string | null;
  bags: number;
  rate: number;
  amount: number;
  source: "unloading" | "unloading_reject" | "loading" | "manual";
  reference: string | null;
  from_place: string | null;
  to_place: string | null;
  remarks: string | null;
  status: "pending" | "confirmed" | "approved" | "cancelled";
  cancel_reason: string | null;
};

const SOURCE: Record<Entry["source"], { label: string; tone: "blue" | "red" | "green" | "slate" }> = {
  unloading: { label: "Unloading (QC)", tone: "blue" },
  unloading_reject: { label: "Rejected bags (QC)", tone: "red" },
  loading: { label: "Loading (dispatch)", tone: "green" },
  manual: { label: "Extra work", tone: "slate" },
};
const STATUS_TONE = { pending: "amber", confirmed: "blue", approved: "green", cancelled: "slate" } as const;

const shift = (d: string, days: number) => {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
};
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "2-digit", month: "short", year: "numeric" });

/**
 * One day of hamali work. Unloading (from purchase QC) and loading (from dispatches) come in by
 * themselves; the labour supervisor gives them a gang, adds extra work, and confirms. Management
 * approves the day, which locks it.
 */
export default async function LabourRegister({ searchParams }: { searchParams: Promise<{ date?: string; error?: string; notice?: string; cancelled?: string }> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("labour");
  const today = todayIST();
  const date = sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) && sp.date <= today ? sp.date : today;
  const canEdit = hasRole(profile, LABOUR_EDITORS);
  const canApprove = hasRole(profile, LABOUR_APPROVERS);

  // Bring in the latest unloading / loading from QC (safe to repeat).
  if (canEdit) await supabase.rpc("labour_pull", { p_from: shift(date, -7), p_to: date });

  const [{ data: rows }, { data: types }, { data: gangs }] = await Promise.all([
    supabase.from("labour_entries").select("*").eq("work_date", date).order("source").order("created_at"),
    supabase.from("labour_work_types").select("id, name, active").order("sort_order"),
    supabase.from("labour_gangs").select("id, name, active").order("name"),
  ]);
  const all = (rows ?? []) as Entry[];
  const entries = sp.cancelled ? all : all.filter((e) => e.status !== "cancelled");
  const live = all.filter((e) => e.status !== "cancelled");
  const typeName = new Map((types ?? []).map((t) => [t.id, t.name]));
  const gangName = new Map((gangs ?? []).map((g) => [g.id, g.name]));
  const activeTypes = (types ?? []).filter((t) => t.active);
  const activeGangs = (gangs ?? []).filter((g) => g.active);
  const pending = live.filter((e) => e.status === "pending");
  const confirmed = live.filter((e) => e.status === "confirmed");
  const noGang = pending.filter((e) => !e.gang_id).length;
  const byGang = new Map<string, { bags: number; amount: number }>();
  for (const e of live) {
    const k = e.gang_id ? (gangName.get(e.gang_id) ?? "—") : "No gang yet";
    const v = byGang.get(k) ?? { bags: 0, amount: 0 };
    byGang.set(k, { bags: v.bags + Number(e.bags), amount: v.amount + Number(e.amount) });
  }
  const total = live.reduce((s, e) => s + Number(e.amount), 0);

  return (
    <>
      <PageHeader
        title="Labour — daily register"
        description="Hamali work of the day. Unloading and loading come in from QC and dispatches by themselves; add any extra work, give each entry its gang, confirm, and management approves the day."
        crumbs={[{ label: "Labour" }]}
      />
      <LabourNav active="register" />
      <Flash error={sp.error} notice={sp.notice} />

      <div className="mb-5 flex flex-wrap items-center gap-2">
        <Link href={`/labour?date=${shift(date, -1)}`} className="btn-secondary px-2" aria-label="Previous day">
          <ChevronLeft className="size-4" />
        </Link>
        <form className="flex items-center gap-2">
          <input type="date" name="date" defaultValue={date} max={today} className="input w-44" aria-label="Day" />
          <button className="btn-secondary">Go</button>
        </form>
        {date < today && (
          <Link href={`/labour?date=${shift(date, 1)}`} className="btn-secondary px-2" aria-label="Next day">
            <ChevronRight className="size-4" />
          </Link>
        )}
        <span className="ml-1 text-[15px] font-bold text-ink">{nice(date)}</span>
        <span className="ml-auto text-[13px] text-muted">
          Day total <b className="text-[16px] text-ink">{inr(total)}</b>
        </span>
      </div>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          {canEdit && (pending.length > 0 || confirmed.length > 0) && (
            <div className="card flex flex-wrap items-end gap-3 p-3">
              {noGang > 0 && (
                <form action={assignGangToAll} className="flex items-end gap-2">
                  <input type="hidden" name="date" value={date} />
                  <label className="label">
                    Give all {noGang} without a gang to
                    <select name="gang_id" className="input mt-1 w-48" required defaultValue="">
                      <option value="" disabled>
                        Choose gang…
                      </option>
                      {activeGangs.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button className="btn-secondary">Apply</button>
                </form>
              )}
              {pending.length > 0 && (
                <form action={confirmReady}>
                  <input type="hidden" name="date" value={date} />
                  <button className="btn-accent">Confirm all ready ({pending.filter((e) => e.gang_id && e.work_type_id).length})</button>
                </form>
              )}
              {canApprove && confirmed.length > 0 && (
                <form action={approveDay} className="ml-auto">
                  <input type="hidden" name="date" value={date} />
                  <button className="btn-primary">Approve day · {confirmed.length} entries</button>
                </form>
              )}
            </div>
          )}
          {activeGangs.length === 0 && canEdit && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-[13px] text-amber-900">
              No gangs yet. <Link href="/labour/gangs" className="font-semibold underline">Add the gangs</Link> first, then give each entry its gang.
            </p>
          )}

          <Card
            title={`Work on ${nice(date)}`}
            actions={
              <Link href={`/labour?date=${date}${sp.cancelled ? "" : "&cancelled=1"}`} className="text-[12px] text-accent underline">
                {sp.cancelled ? "Hide cancelled" : "Show cancelled"}
              </Link>
            }
          >
            {entries.length === 0 ? (
              <Empty>No work recorded on this day yet. Unloading and loading appear here once QC / dispatch is posted.</Empty>
            ) : (
              <div className="overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Entry</th>
                      <th>Work</th>
                      <th>Gang</th>
                      <th className="num">Bags</th>
                      <th className="num">Rate</th>
                      <th className="num">Amount</th>
                      <th>Status</th>
                      {canEdit && <th />}
                    </tr>
                  </thead>
                  <tbody>
                    {entries.map((e) => {
                      const open = canEdit && (e.status === "pending" || e.status === "confirmed");
                      const f = `e-${e.id}`;
                      return (
                        <tr key={e.id} className={e.status === "cancelled" ? "opacity-50" : ""}>
                          <td className="min-w-44">
                            <Badge tone={SOURCE[e.source].tone}>{SOURCE[e.source].label}</Badge>
                            <span className="mt-1 block text-[12px] text-ink">{e.reference ?? e.entry_no}</span>
                            {(e.from_place || e.to_place) && (
                              <span className="block text-[11px] text-muted">
                                {e.from_place ?? "?"} → {e.to_place ?? "?"}
                              </span>
                            )}
                            {open ? (
                              <input form={f} name="remarks" defaultValue={e.remarks ?? ""} placeholder="Remarks" className="input mt-1 py-1 text-[12px]" aria-label="Remarks" />
                            ) : (
                              e.remarks && <span className="block text-[11px] text-muted">{e.remarks}</span>
                            )}
                            {e.status === "cancelled" && <span className="block text-[11px] text-danger">Cancelled: {e.cancel_reason ?? "—"}</span>}
                          </td>
                          <td className="min-w-52">
                            {open ? (
                              <select form={f} name="work_type_id" defaultValue={e.work_type_id ?? ""} className="input" aria-label="Work">
                                <option value="">Choose work…</option>
                                {activeTypes.map((t) => (
                                  <option key={t.id} value={t.id}>
                                    {t.name}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              (e.work_type_id && typeName.get(e.work_type_id)) ?? "—"
                            )}
                          </td>
                          <td className="min-w-40">
                            {open ? (
                              <select form={f} name="gang_id" defaultValue={e.gang_id ?? ""} className="input" aria-label="Gang">
                                <option value="">Choose gang…</option>
                                {activeGangs.map((g) => (
                                  <option key={g.id} value={g.id}>
                                    {g.name}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              (e.gang_id && gangName.get(e.gang_id)) ?? "—"
                            )}
                          </td>
                          <td className="num w-24">
                            {open ? (
                              <input form={f} name="bags" type="number" min="0.01" step="0.01" defaultValue={Number(e.bags)} className="input text-right" aria-label="Bags" />
                            ) : (
                              Number(e.bags).toLocaleString("en-IN")
                            )}
                          </td>
                          <td className="num">{inr(e.rate)}</td>
                          <td className="num font-semibold text-ink">{inr(e.amount)}</td>
                          <td>
                            <Badge tone={STATUS_TONE[e.status]}>{e.status}</Badge>
                          </td>
                          {canEdit && (
                            <td className="whitespace-nowrap">
                              {open && (
                                <form id={f} action={saveEntry} className="flex gap-1">
                                  <input type="hidden" name="id" value={e.id} />
                                  <input type="hidden" name="date" value={date} />
                                  <button name="intent" value="save" className="btn-secondary py-1 text-xs">
                                    Save
                                  </button>
                                  {e.status === "pending" && (
                                    <button name="intent" value="confirm" className="btn-accent py-1 text-xs">
                                      Save & confirm
                                    </button>
                                  )}
                                </form>
                              )}
                              {(open || (canApprove && e.status === "approved")) && (
                                <details className="mt-1">
                                  <summary className="cursor-pointer text-[11px] text-danger">Cancel…</summary>
                                  <form action={cancelEntry} className="mt-1 flex gap-1">
                                    <input type="hidden" name="id" value={e.id} />
                                    <input type="hidden" name="date" value={date} />
                                    <input name="reason" required placeholder="Reason" className="input py-1 text-xs" />
                                    <button className="btn-danger py-1 text-xs">Cancel</button>
                                  </form>
                                </details>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>

        <div className="space-y-5">
          {canEdit && (
            <Card tone="#c08a24" title="Add extra work">
              <form action={addExtraWork} className="grid gap-3 p-4">
                <input type="hidden" name="date" value={date} />
                <p className="-mt-1 text-xs text-muted">Work that is not recorded at unloading or loading — e.g. a transfer, stack to stack, packing.</p>
                <label className="label">
                  Date
                  <input type="date" name="work_date" defaultValue={date} max={today} className="input mt-1" required />
                </label>
                <label className="label">
                  Work *
                  <select name="work_type_id" className="input mt-1" required defaultValue="">
                    <option value="" disabled>
                      Choose work…
                    </option>
                    {activeTypes.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="label">
                  Gang
                  <select name="gang_id" className="input mt-1" defaultValue="">
                    <option value="">Choose later</option>
                    {activeGangs.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="label">
                  Number of bags *
                  <input name="bags" type="number" min="0.01" step="0.01" className="input mt-1" required />
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="label">
                    From
                    <input name="from_place" className="input mt-1" placeholder="e.g. Godown 1" />
                  </label>
                  <label className="label">
                    To
                    <input name="to_place" className="input mt-1" placeholder="e.g. Godown 2" />
                  </label>
                </div>
                <label className="label">
                  Remarks
                  <textarea name="remarks" rows={2} className="input mt-1" placeholder="What was done and why" />
                </label>
                <button className="btn-primary">Add work</button>
              </form>
            </Card>
          )}

          <Card title="Day total by gang">
            {byGang.size === 0 ? (
              <Empty>Nothing yet.</Empty>
            ) : (
              <table className="table">
                <tbody>
                  {[...byGang.entries()].map(([g, v]) => (
                    <tr key={g}>
                      <td className="font-semibold text-ink">{g}</td>
                      <td className="num">{v.bags.toLocaleString("en-IN")} bags</td>
                      <td className="num font-semibold text-ink">{inr(v.amount)}</td>
                    </tr>
                  ))}
                  <tr className="bg-canvas font-bold">
                    <td>Total</td>
                    <td />
                    <td className="num text-ink">{inr(total)}</td>
                  </tr>
                </tbody>
              </table>
            )}
            <p className="border-t border-line p-3 text-[11px] text-muted">
              Pending and confirmed work is included here; only approved work counts towards what a gang is owed.
            </p>
          </Card>
        </div>
      </div>
    </>
  );
}
