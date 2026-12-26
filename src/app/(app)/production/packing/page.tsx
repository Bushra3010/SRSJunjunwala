import { randomUUID } from "node:crypto";
import Link from "next/link";
import { ProductionNav } from "@/components/production";
import { Badge, Card, Empty, Flash, Note, PageHeader } from "@/components/ui";
import { hasRole, requireModule } from "@/lib/auth";
import { dateTime, todayIST } from "@/lib/format";
import { loadMasters, q, riceLengths } from "@/lib/production";
import { PRODUCTION_APPROVERS, STAGE_OPERATORS } from "@/lib/roles";
import { cancelFill, cancelPacking, countTank, fillTank, packTank, saveTank } from "./actions";

export const metadata = { title: "Rice tanks & packing · Production" };

type Tank = {
  tank_id: string;
  name: string;
  capacity_kg: number | null;
  /** What is in it now, or was last; empty for a tank never used. */
  variety_id: string | null;
  variety: string | null;
  rice_length: string | null;
  grade_id: string | null;
  grade: string | null;
  active: boolean;
  balance_kg: number;
};
type Output = { output_id: string; batch_no: string; variety_id: string; variety: string; grade_id: string; grade: string; kind: string; left_kg: number };
type Recovery = {
  variety_id: string | null;
  variety: string;
  rice_length: string | null;
  standard_pct: number | null;
  paddy_kg: number;
  rice_kg: number;
  by_product_kg: number;
  packed_kg: number;
  in_tanks_kg: number;
};

const isDay = (v?: string) => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
const pctOf = (a: number, b: number) => (Number(b) ? (Number(a) / Number(b)) * 100 : null);
const pct = (v: number | null) => (v === null ? "—" : `${v.toFixed(1)}%`);

/** Rice tanks (one length at a time), packing out of them, and the recovery of each length. */
export default async function PackingPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string; error?: string; notice?: string }> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("processing");
  const canPack = hasRole(profile, STAGE_OPERATORS.output);
  const canManage = hasRole(profile, PRODUCTION_APPROVERS);
  const to = isDay(sp.to) ? sp.to! : todayIST();
  const from = isDay(sp.from) ? sp.from! : `${to.slice(0, 8)}01`;
  const [m, tanksRes, outRes, recRes, packRes, fillRes, graderRes] = await Promise.all([
    loadMasters(),
    supabase.rpc("rice_tank_status"),
    supabase.rpc("outputs_for_tanks"),
    supabase.rpc("variety_recovery", { p_from: from, p_to: to }),
    supabase.from("rice_packings").select("*").order("packed_at", { ascending: false }).limit(50),
    supabase.from("rice_tank_fills").select("id, tank_id, qty_kg, created_at, cancelled_at, cancel_reason, output:production_batches(batch_no)").order("created_at", { ascending: false }).limit(30),
    supabase.from("grader_runs").select("id, variety_id, started_at, ended_at, set_by").order("started_at", { ascending: false }).limit(10),
  ]);

  const header = (
    <>
      <PageHeader
        title="Rice tanks & packing"
        description="A tank holds one length at a time: pack it empty, change the grader, then the next length goes in. Every length's recovery stays separate."
        crumbs={[{ label: "Production", href: "/production" }]}
      />
      <ProductionNav active="packing" />
      <Flash error={sp.error} notice={sp.notice} />
    </>
  );
  if (tanksRes.error) {
    return (
      <>
        {header}
        <Note>Rice tanks could not be loaded. The database change of 25 Dec may not be applied yet. ({tanksRes.error.message})</Note>
      </>
    );
  }
  const tanks = (tanksRes.data ?? []) as Tank[];
  const active = tanks.filter((t) => t.active);
  const outputs = (outRes.data ?? []) as Output[];
  const recovery = (recRes.data ?? []) as Recovery[];
  type Packing = { id: string; packing_no: string; tank_id: string; variety_id: string; bag_kg: number; bags: number; qty_kg: number; packed_at: string; note: string | null; cancelled_at: string | null; cancel_reason: string | null };
  const packings = (packRes.data ?? []) as Packing[];
  type Fill = { id: string; tank_id: string; qty_kg: number; created_at: string; cancelled_at: string | null; cancel_reason: string | null; output: { batch_no: string } | null };
  const fills = (fillRes.data ?? []) as unknown as Fill[];
  const tankName = (id: string) => tanks.find((t) => t.tank_id === id)?.name ?? "—";
  const fits = (t: Tank, o: Output) => (Number(t.balance_kg) < 1 || t.variety_id === o.variety_id) && (t.grade_id ? t.grade_id === o.grade_id : o.kind === "rice");

  const lengths = riceLengths(m);
  const tankLengths = (t?: Tank) => {
    const own = t?.variety_id ? m.varietyById.get(t.variety_id) : undefined;
    return own && !lengths.includes(own) ? [own, ...lengths] : lengths;
  };
  type Run = { id: string; variety_id: string; started_at: string; ended_at: string | null; set_by: string | null };
  const runs = (graderRes.data ?? []) as Run[];

  const tankFields = (t?: Tank) => (
    <>
      {t && <input type="hidden" name="id" value={t.tank_id} />}
      <label className="label block">
        Tank name
        <input name="name" className="input mt-1" defaultValue={t?.name} placeholder="Rice Tank 1" required />
      </label>
      <label className="label block">
        Length in it now
        <select name="variety_id" className="input mt-1" defaultValue={t?.variety_id ?? ""}>
          <option value="">Taken from the first rice put in</option>
          {tankLengths(t).map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </label>
      <label className="label block">
        Grade
        <select name="grade_id" className="input mt-1" defaultValue={t?.grade_id ?? ""}>
          <option value="">All rice grades</option>
          {m.grades.map((g) => (
            <option key={g.id} value={g.id}>
              Only {g.name}
            </option>
          ))}
        </select>
      </label>
      <label className="label block">
        Capacity (q)
        <input name="capacity_q" type="number" min="0.01" step="0.01" className="input mt-1" defaultValue={t?.capacity_kg ? Number(t.capacity_kg) / 100 : ""} placeholder="No limit" />
      </label>
    </>
  );
  const cancel = (id: string, action: (fd: FormData) => Promise<never>, label: string) => (
    <details>
      <summary className="btn-secondary cursor-pointer list-none py-1 text-xs">{label}</summary>
      <form action={action} className="mt-2 flex gap-2">
        <input type="hidden" name="id" value={id} />
        <input name="reason" className="input w-40" placeholder="Reason" aria-label="Reason" required />
        <button className="btn-danger py-1 text-xs">Confirm</button>
      </form>
    </details>
  );

  return (
    <>
      {header}
      <Card
        title="Recovery by length"
        className="mb-6"
        actions={
          <form className="flex flex-wrap items-center gap-2" action="/production/packing">
            <input name="from" type="date" className="input w-auto" defaultValue={from} max={todayIST()} aria-label="From" />
            <input name="to" type="date" className="input w-auto" defaultValue={to} max={todayIST()} aria-label="To" />
            <button className="btn-secondary">Show</button>
          </form>
        }
      >
        {recovery.length === 0 ? (
          <Empty>Nothing was milled or packed in this period.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Length</th>
                  <th className="num">Paddy milled</th>
                  <th className="num">Rice made</th>
                  <th className="num">Standard</th>
                  <th className="num">Recovery</th>
                  <th className="num">Difference</th>
                  <th className="num">By-products</th>
                  <th className="num">Packed</th>
                  <th className="num">Packed ÷ paddy</th>
                  <th className="num">In tanks now</th>
                </tr>
              </thead>
              <tbody>
                {recovery.map((r) => {
                  const got = pctOf(r.rice_kg, r.paddy_kg);
                  const diff = got !== null && Number(r.rice_kg) > 0 && r.standard_pct !== null ? got - Number(r.standard_pct) : null;
                  return (
                    <tr key={r.variety_id ?? "mixed"}>
                      <td className="font-bold text-ink">
                        {r.variety}
                        {r.rice_length && <span className="font-normal text-muted"> · length {r.rice_length}</span>}
                      </td>
                      <td className="num">{q(r.paddy_kg)}</td>
                      <td className="num">{q(r.rice_kg)}</td>
                      <td className="num">{r.standard_pct === null ? "not set" : `${Number(r.standard_pct)}%`}</td>
                      <td className="num font-bold text-ink">{pct(got)}</td>
                      <td className={`num font-bold ${diff === null ? "" : diff < -0.05 ? "text-[#b30a0a]" : "text-[#08743a]"}`}>{diff === null ? "—" : `${diff > 0 ? "+" : ""}${diff.toFixed(1)}`}</td>
                      <td className="num">{q(r.by_product_kg)}</td>
                      <td className="num">{q(r.packed_kg)}</td>
                      <td className="num">{pct(pctOf(r.packed_kg, r.paddy_kg))}</td>
                      <td className="num">{q(r.in_tanks_kg)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="border-t border-line px-5 py-3 text-[12px] text-muted">
          Rice made is what was recorded on Outputs from the paddy milled in these days. Packing may be of rice milled earlier, so compare it over a longer period.
        </p>
      </Card>

      {active.length === 0 ? (
        <Card className="mb-6">
          <Empty>No rice tank yet. {canManage ? "Add the first one below." : "The production manager adds them here."}</Empty>
        </Card>
      ) : (
        <div className="mb-6 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {active.map((t) => {
            const bal = Number(t.balance_kg);
            return (
              <Card key={t.tank_id} title={t.name} actions={bal < 1 ? <Badge tone="slate">Empty</Badge> : <Badge tone="green">{t.variety}</Badge>}>
                <div className="space-y-3 p-4">
                  <div>
                    <p className="text-[28px] leading-none font-extrabold tabular-nums text-ink">{q(bal)}</p>
                    <p className="mt-1 text-[12px] text-muted">
                      {t.grade ? `Only ${t.grade}` : "All rice grades"}
                      {t.rice_length ? ` · length ${t.rice_length}` : ""}
                      {t.capacity_kg ? ` · holds ${q(t.capacity_kg)}` : ""}
                    </p>
                  </div>
                  {canPack && bal > 0 && (
                    <form action={packTank} className="grid grid-cols-2 gap-2 border-t border-line pt-3">
                      <input type="hidden" name="tank_id" value={t.tank_id} />
                      <input type="hidden" name="request_id" value={randomUUID()} />
                      <label className="label block">
                        Bag weight (kg)
                        <input name="bag_kg" type="number" min="0.01" step="0.01" className="input mt-1" required />
                      </label>
                      <label className="label block">
                        Bags
                        <input name="bags" type="number" min="1" step="1" className="input mt-1" required />
                      </label>
                      <input name="note" className="input col-span-2" placeholder="Brand or remark (optional)" aria-label="Remark" />
                      <button className="btn-primary col-span-2 justify-center">Pack from this tank</button>
                    </form>
                  )}
                  {canPack && t.variety_id && (
                    <details className="border-t border-line pt-3">
                      <summary className="cursor-pointer text-[13px] font-semibold text-accent">Tank is empty, or holds a different quantity</summary>
                      <form action={countTank} className="mt-2 grid grid-cols-2 gap-2">
                        <input type="hidden" name="tank_id" value={t.tank_id} />
                        <input type="hidden" name="name" value={t.name} />
                        <label className="label block">
                          Really in it (q)
                          <input name="actual_q" type="number" min="0" step="0.01" defaultValue="0" className="input mt-1" required />
                        </label>
                        <label className="label block">
                          Reason
                          <input name="reason" className="input mt-1" defaultValue="Tank emptied" required />
                        </label>
                        <button className="btn-secondary col-span-2 justify-center">Save the real quantity</button>
                        <p className="col-span-2 text-[12px] text-muted">A difference of more than 1 q is corrected by the production manager or admin.</p>
                      </form>
                    </details>
                  )}
                  {canManage && (
                    <details className="border-t border-line pt-3">
                      <summary className="cursor-pointer text-[13px] font-semibold text-accent">Change tank</summary>
                      <form action={saveTank} className="mt-2 grid gap-2">
                        {tankFields(t)}
                        <label className="label block">
                          Use
                          <select name="active" className="input mt-1" defaultValue="1">
                            <option value="1">In use</option>
                            <option value="0">Not in use</option>
                          </select>
                        </label>
                        <button className="btn-secondary justify-center">Save tank</button>
                        {bal >= 1 && <p className="text-[12px] text-muted">The length and grade can change only once the tank is empty.</p>}
                      </form>
                    </details>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <Card title="Grader" className="mb-6" actions={<Link href="/mill" className="text-[13px] font-semibold text-accent underline">Change on the mill screen</Link>}>
        {runs.length === 0 ? (
          <Empty>The grader has not been set to a length yet. The foreman sets it on the mill screen.</Empty>
        ) : (
          <ul className="divide-y divide-line">
            {runs.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-[13px]">
                <b className="text-ink">{m.varietyById.get(r.variety_id)?.name ?? "—"}</b>
                {!r.ended_at && <Badge tone="green">Now</Badge>}
                <span className="text-muted">
                  {dateTime(r.started_at)} {r.ended_at ? `to ${dateTime(r.ended_at)}` : "onwards"} · {m.userName(r.set_by)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <div className="mb-6 grid gap-6 xl:grid-cols-[1.6fr_1fr]">
        <Card tone="#c08a24" title={`Milled output not in a tank yet (${outputs.length})`}>
          {outputs.length === 0 ? (
            <Empty>Everything recorded on Outputs is in a tank.</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>Output</th>
                    <th>Variety</th>
                    <th>Grade</th>
                    <th className="num">Left</th>
                    <th>Put in tank</th>
                  </tr>
                </thead>
                <tbody>
                  {outputs.map((o) => {
                    const ok = active.filter((t) => fits(t, o));
                    return (
                      <tr key={o.output_id}>
                        <td className="font-mono text-xs">{o.batch_no}</td>
                        <td className="font-bold text-ink">{o.variety}</td>
                        <td>{o.grade}</td>
                        <td className="num">{q(o.left_kg)}</td>
                        <td>
                          {!canPack ? (
                            "—"
                          ) : ok.length === 0 ? (
                            <span className="text-[12px] text-muted">
                              No empty tank, and none with {o.variety}
                              {o.kind === "rice" ? "" : ` ${o.grade}`}
                            </span>
                          ) : (
                            <form action={fillTank} className="flex flex-wrap items-center gap-2">
                              <input type="hidden" name="output_id" value={o.output_id} />
                              <input type="hidden" name="batch_no" value={o.batch_no} />
                              <input type="hidden" name="request_id" value={randomUUID()} />
                              <select name="tank_id" className="input w-auto" aria-label={`Tank for ${o.batch_no}`}>
                                {ok.map((t) => (
                                  <option key={t.tank_id} value={t.tank_id}>
                                    {t.name}
                                  </option>
                                ))}
                              </select>
                              <input name="qty_q" type="number" min="0.01" step="0.01" className="input w-24" placeholder="All (q)" aria-label="Quantity in quintals, empty for all" />
                              <button className="btn-primary py-1">Put in</button>
                            </form>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        {canManage && (
          <Card title="Add a rice tank">
            <form action={saveTank} className="grid gap-3 p-4">
              {tankFields()}
              <button className="btn-primary justify-center">Add tank</button>
            </form>
          </Card>
        )}
      </div>

      <div className="grid gap-6 xl:grid-cols-[1.6fr_1fr]">
        <Card title="Packing register">
          {packings.length === 0 ? (
            <Empty>Nothing packed yet.</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>No.</th>
                    <th>Packed</th>
                    <th>Tank</th>
                    <th>Variety</th>
                    <th className="num">Bags</th>
                    <th className="num">Quantity</th>
                    <th>Remark</th>
                    {canManage && <th />}
                  </tr>
                </thead>
                <tbody>
                  {packings.map((p) => (
                    <tr key={p.id} className={p.cancelled_at ? "opacity-60" : ""}>
                      <td className="font-semibold whitespace-nowrap">{p.packing_no}</td>
                      <td className="text-xs whitespace-nowrap">{dateTime(p.packed_at)}</td>
                      <td>{tankName(p.tank_id)}</td>
                      <td>{m.varietyById.get(p.variety_id)?.name ?? "—"}</td>
                      <td className="num whitespace-nowrap">
                        {p.bags} × {Number(p.bag_kg)} kg
                      </td>
                      <td className="num">{q(p.qty_kg)}</td>
                      <td className="text-xs">{p.cancelled_at ? `Cancelled: ${p.cancel_reason}` : (p.note ?? "")}</td>
                      {canManage && <td>{!p.cancelled_at && cancel(p.id, cancelPacking, "Cancel")}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        <Card title="Put into tanks">
          {fills.length === 0 ? (
            <Empty>No rice has been put in a tank yet.</Empty>
          ) : (
            <ul className="divide-y divide-line">
              {fills.map((f) => (
                <li key={f.id} className={`flex flex-wrap items-center gap-2 px-4 py-2.5 text-[13px] ${f.cancelled_at ? "opacity-60" : ""}`}>
                  <span className="flex-1">
                    <b className="text-ink">{q(f.qty_kg)}</b> of {f.output?.batch_no} → {tankName(f.tank_id)}
                    <span className="block text-[11px] text-muted">
                      {dateTime(f.created_at)}
                      {f.cancelled_at ? ` · taken out: ${f.cancel_reason}` : ""}
                    </span>
                  </span>
                  {canManage && !f.cancelled_at && cancel(f.id, cancelFill, "Take out")}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}
