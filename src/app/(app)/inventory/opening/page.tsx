import { randomUUID } from "node:crypto";
import { Badge, Card, Empty, Flash, Note, PageHeader, Tabs } from "@/components/ui";
import { hasRole, requireModule } from "@/lib/auth";
import { date, dateTime, todayIST, wt } from "@/lib/format";
import { inCategory, typeOf, OTHER_TYPE, type SortableVariety } from "@/lib/varieties";
import { addOpening, cancelOpening } from "./actions";

export const metadata = { title: "Opening stock · Inventory" };

type Entry = {
  id: string;
  lot_no: string;
  kind: "paddy" | "rice";
  variety_id: string;
  location_id: string;
  tank_id: string | null;
  qty_kg: number;
  as_of: string;
  note: string | null;
  created_at: string;
  cancelled_at: string | null;
  cancel_reason: string | null;
};
type Tank = { tank_id: string; name: string; variety_id: string | null; variety: string | null; balance_kg: number; active: boolean };

/** What the mill already had on the day the ERP starts: paddy and rice, per variety. */
export default async function OpeningStockPage({ searchParams }: { searchParams: Promise<{ kind?: string; error?: string; notice?: string }> }) {
  const sp = await searchParams;
  const kind = sp.kind === "rice" ? "rice" : "paddy";
  const { supabase, profile } = await requireModule("inventory");
  const canEdit = hasRole(profile, ["admin", "management"]);
  const [varietiesRes, locationsRes, tanksRes, entriesRes] = await Promise.all([
    supabase.from("varieties").select("*").order("name"),
    supabase.from("locations").select("id, name, kind, active").order("name"),
    kind === "rice" ? supabase.rpc("rice_tank_status") : Promise.resolve({ data: [] }),
    supabase.from("opening_stock").select("*").order("created_at", { ascending: false }).limit(200),
  ]);
  const all = (varietiesRes.data ?? []) as (SortableVariety & { active: boolean })[];
  const varieties = inCategory(all.filter((v) => v.active), kind).sort((a, b) => typeOf(a).localeCompare(typeOf(b)) || a.name.localeCompare(b.name));
  const allowed = kind === "paddy" ? ["yard", "raw_store", "other"] : ["finished_store", "other"];
  const locations = (locationsRes.data ?? []).filter((l) => l.active && allowed.includes(l.kind));
  const tanks = ((tanksRes.data ?? []) as Tank[]).filter((t) => t.active);
  const entries = (entriesRes.data ?? []) as Entry[];
  const vName = (id: string) => all.find((v) => v.id === id)?.name ?? "—";
  const lName = (id: string) => (locationsRes.data ?? []).find((l) => l.id === id)?.name ?? "—";
  const live = entries.filter((e) => !e.cancelled_at);
  const total = (k: string) => live.filter((e) => e.kind === k).reduce((a, e) => a + Number(e.qty_kg), 0);

  return (
    <>
      <PageHeader
        title="Opening stock"
        description="Enter once what is already lying in the mill, per variety. It is added to the stock at once; paddy can then go to the soaking tanks and rice can be sold."
        crumbs={[{ label: "Inventory", href: "/inventory" }]}
      />
      <Flash error={sp.error} notice={sp.notice} />
      <Tabs
        active={kind}
        tabs={[
          { key: "paddy", label: `Paddy · ${wt(total("paddy"))}`, href: "/inventory/opening?kind=paddy" },
          { key: "rice", label: `Rice · ${wt(total("rice"))}`, href: "/inventory/opening?kind=rice" },
        ]}
      />
      {entriesRes.error ? (
        <Note>Opening stock cannot be entered yet: the database change of 26 Dec is not applied. ({entriesRes.error.message})</Note>
      ) : (
        <div className="grid items-start gap-6 xl:grid-cols-[1fr_1.2fr]">
          {canEdit && (
            <Card title={kind === "paddy" ? "Paddy in the yard and godowns" : "Rice in the store and tanks"}>
              {locations.length === 0 ? (
                <Empty>No {kind === "paddy" ? "yard or godown" : "rice store"} yet. Add it in Admin settings → Masters → Locations.</Empty>
              ) : (
                <form action={addOpening} className="space-y-4 p-4" key={kind}>
                  <input type="hidden" name="kind" value={kind} />
                  <input type="hidden" name="request_id" value={randomUUID()} />
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="label block">
                      Where is it? *
                      <select name="location_id" className="input mt-1" required defaultValue={locations.length === 1 ? locations[0].id : ""}>
                        <option value="" disabled>
                          Choose the place
                        </option>
                        {locations.map((l) => (
                          <option key={l.id} value={l.id}>
                            {l.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="label block">
                      Stock as on
                      <input name="as_of" type="date" className="input mt-1" defaultValue={todayIST()} max={todayIST()} required />
                    </label>
                  </div>
                  <div className="overflow-x-auto rounded-lg border border-line">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Variety</th>
                          <th className="num">Quantity (q)</th>
                          {kind === "rice" && tanks.length > 0 && <th>In a rice tank?</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {varieties.map((v) => (
                          <tr key={v.id}>
                            <td className="font-bold text-ink">
                              <input type="hidden" name="variety_id" value={v.id} />
                              {v.name}
                              {kind === "rice" && typeOf(v) !== OTHER_TYPE && <span className="font-normal text-muted"> · {typeOf(v)}</span>}
                            </td>
                            <td className="num">
                              <input name={`q_${v.id}`} type="number" min="0" step="0.01" className="input w-32 text-right" aria-label={`${v.name} quantity in quintals`} />
                            </td>
                            {kind === "rice" && tanks.length > 0 && (
                              <td>
                                <select name={`tank_${v.id}`} className="input" aria-label={`Rice tank for ${v.name}`} defaultValue="">
                                  <option value="">No, in bags</option>
                                  {tanks
                                    .filter((t) => Number(t.balance_kg) < 1 || t.variety_id === v.id)
                                    .map((t) => (
                                      <option key={t.tank_id} value={t.tank_id}>
                                        {t.name}
                                      </option>
                                    ))}
                                </select>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <input name="note" className="input" placeholder="Note (optional)" aria-label="Note" />
                  <button className="btn-primary min-h-11 w-full justify-center">Save opening stock</button>
                  <p className="text-[12px] text-muted">Leave a variety empty if there is none. For stock in another place, save this one and enter again with that place.</p>
                </form>
              )}
            </Card>
          )}
          <Card title="Entries" className={canEdit ? "" : "xl:col-span-2"}>
            {entries.filter((e) => e.kind === kind).length === 0 ? (
              <Empty>No opening {kind} entered yet.</Empty>
            ) : (
              <div className="overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Entry</th>
                      <th>Variety</th>
                      <th>Place</th>
                      <th className="num">Quantity</th>
                      {canEdit && <th />}
                    </tr>
                  </thead>
                  <tbody>
                    {entries
                      .filter((e) => e.kind === kind)
                      .map((e) => (
                        <tr key={e.id} className={e.cancelled_at ? "opacity-60" : ""}>
                          <td>
                            <b className="text-ink">{e.lot_no}</b>
                            <div className="text-[11px] text-muted">
                              as on {date(e.as_of)} · entered {dateTime(e.created_at)}
                            </div>
                          </td>
                          <td>{vName(e.variety_id)}</td>
                          <td>
                            {lName(e.location_id)}
                            {e.tank_id && <div className="text-[11px] text-muted">{tanks.find((t) => t.tank_id === e.tank_id)?.name}</div>}
                            {e.note && <div className="text-[11px] text-muted">{e.note}</div>}
                          </td>
                          <td className="num font-bold">{wt(e.qty_kg)}</td>
                          {canEdit && (
                            <td>
                              {e.cancelled_at ? (
                                <Badge tone="red">Cancelled: {e.cancel_reason}</Badge>
                              ) : (
                                <details>
                                  <summary className="btn-secondary cursor-pointer list-none py-1 text-xs">Cancel</summary>
                                  <form action={cancelOpening} className="mt-2 flex gap-2">
                                    <input type="hidden" name="id" value={e.id} />
                                    <input type="hidden" name="kind" value={kind} />
                                    <input type="hidden" name="lot_no" value={e.lot_no} />
                                    <input name="reason" className="input w-40" placeholder="Reason" aria-label="Reason" required />
                                    <button className="btn-danger py-1 text-xs">Confirm</button>
                                  </form>
                                </details>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      )}
    </>
  );
}
