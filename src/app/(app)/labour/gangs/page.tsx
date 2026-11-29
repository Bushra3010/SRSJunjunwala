import { Card, Empty, Flash, PageHeader } from "@/components/ui";
import { LabourNav, inr } from "@/components/labour-nav";
import { hasRole, requireModule } from "@/lib/auth";
import { LABOUR_EDITORS, LABOUR_PAYERS } from "@/lib/roles";
import { date as fmtDate, todayIST } from "@/lib/format";
import { cancelLabourPayment, recordLabourPayment, saveGang } from "../actions";

export const metadata = { title: "Gangs & payments · Labour" };

type Balance = { gang_id: string; gang: string; head_name: string | null; bags: number; earned: number; paid: number; balance: number; pending_amount: number };
type Gang = { id: string; name: string; head_name: string | null; phone: string | null; active: boolean };
type Payment = { id: string; payment_no: string; gang_id: string; amount: number; paid_on: string; mode: string; reference: string | null; period_from: string | null; period_to: string | null; remarks: string | null; status: string; cancel_reason: string | null };

/** What each gang has earned (approved work), been paid and is owed; record payments. */
export default async function LabourGangs({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("labour");
  const canPay = hasRole(profile, LABOUR_PAYERS);
  const canEdit = hasRole(profile, LABOUR_EDITORS);
  const today = todayIST();
  const [{ data: bal }, { data: gangs }, { data: pays }] = await Promise.all([
    supabase.rpc("labour_gang_balances"),
    supabase.from("labour_gangs").select("*").order("name"),
    supabase.from("labour_payments").select("*").order("paid_on", { ascending: false }).order("created_at", { ascending: false }).limit(100),
  ]);
  const balances = (bal ?? []) as Balance[];
  const gangList = (gangs ?? []) as Gang[];
  const gangName = new Map(gangList.map((g) => [g.id, g.name]));
  const owed = balances.reduce((s, b) => s + Number(b.balance), 0);

  return (
    <>
      <PageHeader
        title="Labour — gangs & payments"
        description="Each gang's earnings from approved work, what has been paid, and what is owed."
        crumbs={[{ label: "Labour", href: "/labour" }]}
      />
      <LabourNav active="gangs" />
      <Flash error={sp.error} notice={sp.notice} />

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-6">
          <Card title={`Owed to gangs: ${inr(owed)}`}>
            {balances.length === 0 ? (
              <Empty>No gangs yet. Add one on the right.</Empty>
            ) : (
              <div className="overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Gang</th>
                      <th className="num">Bags (approved)</th>
                      <th className="num">Earned</th>
                      <th className="num">Paid</th>
                      <th className="num">Owed</th>
                      <th className="num">Not yet approved</th>
                    </tr>
                  </thead>
                  <tbody>
                    {balances.map((b) => (
                      <tr key={b.gang_id}>
                        <td>
                          <span className="font-semibold text-ink">{b.gang}</span>
                          {b.head_name && <span className="block text-[11px] text-muted">{b.head_name}</span>}
                        </td>
                        <td className="num">{Number(b.bags).toLocaleString("en-IN")}</td>
                        <td className="num">{inr(b.earned)}</td>
                        <td className="num">{inr(b.paid)}</td>
                        <td className={`num font-bold ${Number(b.balance) > 0 ? "text-[#a11a1a]" : "text-ink"}`}>{inr(b.balance)}</td>
                        <td className="num text-muted">{inr(b.pending_amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Payments">
            {!pays?.length ? (
              <Empty>No payments yet.</Empty>
            ) : (
              <div className="overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>No.</th>
                      <th>Date</th>
                      <th>Gang</th>
                      <th className="num">Amount</th>
                      <th>Mode</th>
                      <th>For</th>
                      {canPay && <th />}
                    </tr>
                  </thead>
                  <tbody>
                    {(pays as Payment[]).map((p) => (
                      <tr key={p.id} className={p.status === "cancelled" ? "opacity-50" : ""}>
                        <td className="font-mono text-xs">{p.payment_no}</td>
                        <td className="whitespace-nowrap">{fmtDate(p.paid_on)}</td>
                        <td>{gangName.get(p.gang_id) ?? "—"}</td>
                        <td className="num font-semibold text-ink">{inr(p.amount)}</td>
                        <td className="text-xs">
                          {p.mode}
                          {p.reference && <span className="block font-mono">{p.reference}</span>}
                        </td>
                        <td className="text-xs">
                          {p.period_from || p.period_to ? `${p.period_from ? fmtDate(p.period_from) : "…"} – ${p.period_to ? fmtDate(p.period_to) : "…"}` : ""}
                          {p.remarks && <span className="block text-muted">{p.remarks}</span>}
                          {p.status === "cancelled" && <span className="block text-danger">Cancelled: {p.cancel_reason}</span>}
                        </td>
                        {canPay && (
                          <td>
                            {p.status === "posted" && (
                              <details>
                                <summary className="cursor-pointer text-[11px] text-danger">Cancel…</summary>
                                <form action={cancelLabourPayment} className="mt-1 flex gap-1">
                                  <input type="hidden" name="id" value={p.id} />
                                  <input name="reason" required placeholder="Reason" className="input py-1 text-xs" />
                                  <button className="btn-danger py-1 text-xs">Cancel</button>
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

        <div className="space-y-5">
          {canPay && gangList.length > 0 && (
            <Card tone="#1f6b32" title="Record a payment">
              <form action={recordLabourPayment} className="grid gap-3 p-4">
                <label className="label">
                  Gang
                  <select name="gang_id" className="input mt-1" required defaultValue="">
                    <option value="" disabled>
                      Choose gang…
                    </option>
                    {balances.map((b) => (
                      <option key={b.gang_id} value={b.gang_id}>
                        {b.gang} — owed {inr(b.balance)}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="label">
                    Amount (₹)
                    <input name="amount" type="number" min="1" step="0.01" required className="input mt-1" />
                  </label>
                  <label className="label">
                    Date
                    <input name="paid_on" type="date" required defaultValue={today} max={today} className="input mt-1" />
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="label">
                    Mode
                    <select name="mode" className="input mt-1" defaultValue="Cash">
                      {["Cash", "UPI", "NEFT", "IMPS", "RTGS", "Cheque", "Other"].map((m) => (
                        <option key={m}>{m}</option>
                      ))}
                    </select>
                  </label>
                  <label className="label">
                    Reference
                    <input name="reference" className="input mt-1" placeholder="UTR / cheque" />
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="label">
                    For work from
                    <input name="period_from" type="date" className="input mt-1" />
                  </label>
                  <label className="label">
                    to
                    <input name="period_to" type="date" className="input mt-1" />
                  </label>
                </div>
                <label className="label">
                  Remarks
                  <input name="remarks" className="input mt-1" />
                </label>
                <button className="btn-accent">Record payment</button>
              </form>
            </Card>
          )}

          <Card title="Gangs">
            <ul className="divide-y divide-line">
              {gangList.map((g) => (
                <li key={g.id} className={`px-4 py-2 ${g.active ? "" : "opacity-50"}`}>
                  {canEdit ? (
                    <details>
                      <summary className="cursor-pointer">
                        <b className="text-ink">{g.name}</b>
                        <span className="text-[12px] text-muted"> {[g.head_name, g.phone].filter(Boolean).join(" · ")}</span>
                      </summary>
                      <form action={saveGang} className="mt-2 grid gap-1.5">
                        <input type="hidden" name="id" value={g.id} />
                        <input name="name" defaultValue={g.name} className="input py-1 text-xs" aria-label="Gang name" />
                        <input name="head_name" defaultValue={g.head_name ?? ""} placeholder="Thekedar / head" className="input py-1 text-xs" aria-label="Head" />
                        <input name="phone" defaultValue={g.phone ?? ""} placeholder="Phone" className="input py-1 text-xs" aria-label="Phone" />
                        <label className="flex items-center gap-1 text-xs">
                          <input type="checkbox" name="active" defaultChecked={g.active} /> Working
                        </label>
                        <button className="btn-secondary py-1 text-xs">Save</button>
                      </form>
                    </details>
                  ) : (
                    <span>
                      <b className="text-ink">{g.name}</b> <span className="text-[12px] text-muted">{g.head_name}</span>
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {canEdit && (
              <form action={saveGang} className="grid gap-2 border-t border-line p-4">
                <p className="text-[13px] font-semibold text-ink">Add a gang</p>
                <input name="name" required placeholder="Gang name, e.g. Raju gang" className="input" />
                <input name="head_name" placeholder="Thekedar / head" className="input" />
                <input name="phone" placeholder="Phone" className="input" inputMode="tel" />
                <button className="btn-primary">Add gang</button>
              </form>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
