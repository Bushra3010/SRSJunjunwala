import { Badge, Card, Flash, Note, PageHeader } from "@/components/ui";
import { LabourNav, inr } from "@/components/labour-nav";
import { hasRole, requireModule } from "@/lib/auth";
import { LABOUR_APPROVERS } from "@/lib/roles";
import { todayIST } from "@/lib/format";
import { saveWorkType, setRate } from "../actions";

export const metadata = { title: "Rate card · Labour" };

type WorkType = {
  id: string;
  name: string;
  category: string;
  auto_rule: "unloading" | "unloading_reject" | "loading" | null;
  bag_kgs: number[];
  variety_match: string | null;
  sort_order: number;
  active: boolean;
};
type Rate = { work_type_id: string; rate: number; effective_from: string };

const AUTO: Record<string, string> = {
  unloading: "Unloading — accepted bags",
  unloading_reject: "Unloading — rejected / returned bags",
  loading: "Loading — dispatch",
};
const CATS = ["unloading", "loading", "packing", "stacking", "dhala", "other"];

/** Per-bag rates. A new rate starts from a date; work before that keeps the old rate. */
export default async function LabourRates({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("labour");
  const canEdit = hasRole(profile, LABOUR_APPROVERS);
  const today = todayIST();
  const [{ data: types }, { data: rates }] = await Promise.all([
    supabase.from("labour_work_types").select("*").order("sort_order"),
    supabase.from("labour_rates").select("work_type_id, rate, effective_from").order("effective_from", { ascending: false }),
  ]);
  const hist = new Map<string, Rate[]>();
  for (const r of (rates ?? []) as Rate[]) hist.set(r.work_type_id, [...(hist.get(r.work_type_id) ?? []), r]);
  const current = (id: string) => (hist.get(id) ?? []).find((r) => r.effective_from <= today);
  const upcoming = (id: string) => (hist.get(id) ?? []).filter((r) => r.effective_from > today);

  return (
    <>
      <PageHeader
        title="Labour — rate card"
        description="Rate per bag for each kind of work. Change a rate from a date: work before that date keeps the old rate, and approved days never change."
        crumbs={[{ label: "Labour", href: "/labour" }]}
      />
      <LabourNav active="rates" />
      <Flash error={sp.error} notice={sp.notice} />
      {!canEdit && (
        <div className="mb-4">
          <Note>Only management or the administrator can change the rates.</Note>
        </div>
      )}

      <Card title={`Rate card (${(types ?? []).length} kinds of work)`}>
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Work</th>
                <th>Used automatically for</th>
                <th className="num">Rate now</th>
                <th>Since</th>
                {canEdit && <th>New rate from a date</th>}
              </tr>
            </thead>
            <tbody>
              {((types ?? []) as WorkType[]).map((t) => {
                const c = current(t.id);
                const up = upcoming(t.id);
                const h = hist.get(t.id) ?? [];
                return (
                  <tr key={t.id} className={t.active ? "" : "opacity-50"}>
                    <td className="min-w-64">
                      <span className="font-semibold text-ink">{t.name}</span>
                      <span className="block text-[11px] text-muted capitalize">{t.category}</span>
                      {h.length > 1 && (
                        <details className="text-[11px] text-muted">
                          <summary className="cursor-pointer">Rate history</summary>
                          {h.map((r) => (
                            <span key={r.effective_from} className="block">
                              {inr(r.rate)} from {r.effective_from}
                            </span>
                          ))}
                        </details>
                      )}
                    </td>
                    <td className="text-[12px]">
                      {t.auto_rule ? (
                        <>
                          <Badge tone="blue">{AUTO[t.auto_rule]}</Badge>
                          {t.auto_rule === "loading" && (
                            <span className="mt-1 block text-muted">
                              {t.variety_match ? `variety contains “${t.variety_match}”` : t.bag_kgs.length ? `${t.bag_kgs.join(" / ")} kg bags` : "—"}
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="text-muted">Entered by hand</span>
                      )}
                      {canEdit && (
                        <details className="mt-1">
                          <summary className="cursor-pointer text-[11px] text-accent">Edit</summary>
                          <form action={saveWorkType} className="mt-2 grid gap-1.5">
                            <input type="hidden" name="id" value={t.id} />
                            <input name="name" defaultValue={t.name} className="input py-1 text-xs" aria-label="Name" />
                            <select name="category" defaultValue={t.category} className="input py-1 text-xs" aria-label="Category">
                              {CATS.map((c) => (
                                <option key={c} value={c}>
                                  {c}
                                </option>
                              ))}
                            </select>
                            <select name="auto_rule" defaultValue={t.auto_rule ?? ""} className="input py-1 text-xs" aria-label="Used automatically for">
                              <option value="">Entered by hand</option>
                              {Object.entries(AUTO).map(([k, v]) => (
                                <option key={k} value={k}>
                                  {v}
                                </option>
                              ))}
                            </select>
                            <input name="bag_kgs" defaultValue={t.bag_kgs.join(", ")} placeholder="Loading: bag kg, e.g. 50, 40" className="input py-1 text-xs" aria-label="Bag weights" />
                            <input name="variety_match" defaultValue={t.variety_match ?? ""} placeholder="Loading: word in variety, e.g. polish" className="input py-1 text-xs" aria-label="Variety word" />
                            <label className="flex items-center gap-1 text-xs">
                              <input type="checkbox" name="active" defaultChecked={t.active} /> In use
                            </label>
                            <button className="btn-secondary py-1 text-xs">Save</button>
                          </form>
                        </details>
                      )}
                    </td>
                    <td className="num text-[15px] font-bold text-ink">{c ? inr(c.rate) : "—"}</td>
                    <td className="text-[12px] whitespace-nowrap">
                      {c?.effective_from ?? "—"}
                      {up.map((u) => (
                        <span key={u.effective_from} className="block text-[#7a5408]">
                          {inr(u.rate)} from {u.effective_from}
                        </span>
                      ))}
                    </td>
                    {canEdit && (
                      <td>
                        <form action={setRate} className="flex items-center gap-1.5">
                          <input type="hidden" name="id" value={t.id} />
                          <input type="hidden" name="name" value={t.name} />
                          <input name="rate" type="number" step="0.01" min="0" required placeholder="₹" className="input w-24 py-1" aria-label={`New rate for ${t.name}`} />
                          <input name="from" type="date" required defaultValue={today} className="input w-40 py-1" aria-label="From date" />
                          <button className="btn-secondary py-1 text-xs">Set</button>
                        </form>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {canEdit && (
        <Card tone="#c08a24" title="Add a kind of work" className="mt-6">
          <form action={saveWorkType} className="flex flex-wrap items-end gap-3 p-4">
            <label className="label">
              Work
              <input name="name" required className="input mt-1 w-72" placeholder="e.g. Packing + Loading – 20KG" />
            </label>
            <label className="label">
              Category
              <select name="category" className="input mt-1" defaultValue="other">
                {CATS.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <label className="label">
              Rate per bag (₹)
              <input name="rate" type="number" step="0.01" min="0" required className="input mt-1 w-28" />
            </label>
            <label className="label">
              From
              <input name="from" type="date" required defaultValue={today} className="input mt-1 w-40" />
            </label>
            <label className="label">
              Loading: bag kg
              <input name="bag_kgs" className="input mt-1 w-32" placeholder="e.g. 20" />
            </label>
            <label className="label">
              Used automatically for
              <select name="auto_rule" className="input mt-1" defaultValue="">
                <option value="">Entered by hand</option>
                {Object.entries(AUTO).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn-primary">Add</button>
          </form>
        </Card>
      )}

      <Card title="How the automatic entries choose a rate" className="mt-6">
        <ul className="space-y-1 p-4 text-[13px] text-muted">
          <li>• <b className="text-ink">Unloading</b>: when a purchase QC is posted, the accepted bags use the work marked “Unloading — accepted bags”, and the rejected / returned bags the work marked “rejected / returned bags”. Rejected bags are paid too.</li>
          <li>• <b className="text-ink">Loading</b>: each line of a posted dispatch uses the loading work whose variety word matches (e.g. Polish), otherwise the one for its bag weight.</li>
          <li>• The labour supervisor can change the work of any entry on the daily register (e.g. to Packing + Loading) before it is approved.</li>
        </ul>
      </Card>
    </>
  );
}
