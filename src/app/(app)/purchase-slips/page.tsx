import Link from "next/link";
import { randomUUID } from "node:crypto";
import { Send } from "lucide-react";
import { Card, Empty, Flash, PageHeader, Tabs } from "@/components/ui";
import { hasRole, requireModule } from "@/lib/auth";
import { ACCOUNT_EDITORS, SLIP_SENDERS, rolesOf } from "@/lib/roles";
import { STATUS_TONE, qtl, rs, slipDate, waPhone, type Slip } from "@/lib/slips";
import { filterQs, querySlips, readFilters } from "@/lib/slips-list";
import { todayIST } from "@/lib/format";
import { buildSlip, enterDeduction, paySlips, setKhad } from "./actions";
import { SlipTable, type SlipRow } from "./slip-table";

export const metadata = { title: "Purchase slips · SRS Factory" };

type SP = { tab?: string; q?: string; from?: string; to?: string; variety?: string; location?: string; send?: string; error?: string; notice?: string };
type Row = Slip & { purchase_slip_lines: { id: string; label: string; pending: boolean; code: string | null; basis: string }[] };

const MODES = ["RTGS", "NEFT", "IMPS", "UPI", "Cheque", "Cash", "Other"];

export default async function SlipsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("purchase-slips");
  const f = readFilters(sp);
  const { tab, q } = f;
  const canEdit = hasRole(profile, ACCOUNT_EDITORS);
  const canSend = hasRole(profile, SLIP_SENDERS);
  const rows = await querySlips<Row>(supabase, f, "*, parties(name), brokers(name, phone), locations(name), purchase_slip_lines(id, label, pending, code, basis)");
  const [{ data: varieties }, { data: locations }, { data: banks }] = await Promise.all([
    supabase.from("varieties").select("name").eq("active", true).order("name"),
    supabase.from("locations").select("id, name").eq("active", true).order("name"),
    canEdit ? supabase.from("bank_accounts").select("id, name").eq("active", true).order("name") : Promise.resolve({ data: [] as { id: string; name: string }[] }),
  ]);
  // "Send to brokers": the ticked (or just paid) slips, one WhatsApp per broker.
  const sendIds = (sp.send ?? "").split(",").filter((x) => /^[0-9a-f-]{36}$/.test(x)).slice(0, 200);
  const toSend = sendIds.length
    ? (((await supabase.from("purchase_slips").select("id, slip_no, rst, net_payable, status, broker_id, brokers(name, phone)").in("id", sendIds)).data ?? []) as unknown as {
        id: string;
        slip_no: string;
        rst: number;
        net_payable: number;
        status: string;
        broker_id: string | null;
        brokers: { name: string; phone: string | null } | null;
      }[])
    : [];
  const groups = [...new Map(toSend.map((x) => [x.broker_id ?? "none", x.brokers])).entries()].map(([key, b]) => ({
    key,
    broker: b,
    slips: toSend.filter((x) => (x.broker_id ?? "none") === key),
  }));
  const { data: types } = await supabase.from("purchase_deduction_types").select("code, entry_roles, entered_later");
  const mayEnter = (code: string | null) => {
    const t = (types ?? []).find((x) => x.code === code);
    return canEdit || (!!t?.entered_later && rolesOf(profile).some((r) => (t.entry_roles as string[]).includes(r)));
  };
  // Posted unloading QC with no live slip (posted before slips existed, or the build failed).
  let missing: { id: string; pid: string; posted_at: string; weighbridge_tickets: { rst: number; vehicle_no: string } | null }[] = [];
  if (canEdit && tab === "all" && !q) {
    const since = new Date(Date.now() - 60 * 86400_000).toISOString();
    const [{ data: posted }, { data: live }] = await Promise.all([
      supabase.from("qc_inbound").select("id, pid, posted_at, weighbridge_tickets(rst, vehicle_no)").eq("status", "posted").gte("posted_at", since).order("posted_at", { ascending: false }).limit(300),
      supabase.from("purchase_slips").select("qc_id").neq("status", "cancelled").gte("created_at", since),
    ]);
    const have = new Set((live ?? []).map((x) => x.qc_id));
    missing = ((posted ?? []) as unknown as typeof missing).filter((x) => !have.has(x.id)).slice(0, 30);
  }
  const href = (t: string) => `/purchase-slips?${filterQs(f, { tab: t })}`;
  const listUrl = `/purchase-slips?${filterQs(f)}`;
  const today = todayIST();
  // Slips whose vehicle-PO deduction waits for the accountant.
  const { data: poCheckIds } = await supabase.rpc("slips_awaiting_po_check");
  const poCheck = new Set((poCheckIds ?? []) as string[]);
  const tableRows: SlipRow[] = rows.map((r) => ({
    id: r.id,
    slip_no: r.slip_no,
    date: slipDate(r.slip_date),
    rst: r.rst,
    vehicle_no: r.vehicle_no,
    party: r.parties?.name ?? null,
    broker: r.brokers?.name ?? null,
    variety: r.variety,
    location: r.locations?.name ?? null,
    net_kg: Number(r.net_kg ?? 0),
    amount: Number(r.amount ?? 0),
    deductions: Number(r.total_deductions ?? 0),
    payable: Number(r.net_payable ?? 0),
    rate_missing: r.rate_per_qtl == null,
    status: r.status,
    po_check: poCheck.has(r.qc_id) && r.status !== "cancelled",
    flag: r.flagged && (r.status === "draft" || r.status === "final") ? r.flag_reason ?? "Over the PO" : null,
    pending: r.purchase_slip_lines.filter((l) => l.pending).map((l) => l.label),
  }));

  return (
    <>
      <PageHeader
        title="Purchase slips"
        description="One slip per purchase truck, made automatically when its unloading QC is posted. Khad and other later deductions are filled in here; the accountant finalises, pays and sends the slip to the broker."
        actions={
          <Link href="/purchase-slips/settings" className="btn-secondary">
            Slip parameters
          </Link>
        }
      />
      <Flash error={sp.error} notice={sp.notice} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Tabs
          active={tab}
          tabs={[
            { key: "all", label: "All", href: href("all") },
            { key: "pending", label: "Khad pending", href: href("pending") },
            // Only when the PO deduction approval is switched on (setting po_deduction_approval) and something waits.
            ...(poCheck.size > 0 || tab === "pocheck" ? [{ key: "pocheck", label: "PO check", href: href("pocheck") }] : []),
            { key: "flagged", label: "Flagged", href: href("flagged") },
            { key: "draft", label: "Draft", href: href("draft") },
            { key: "final", label: "Final (to pay)", href: href("final") },
            { key: "paid", label: "Paid", href: href("paid") },
            { key: "cancelled", label: "Cancelled", href: href("cancelled") },
          ]}
        />
      </div>
      <form className="card mb-4 flex flex-wrap items-end gap-3 p-4">
        <input type="hidden" name="tab" value={tab === "all" ? "" : tab} />
        <label className="label">
          From
          <input name="from" type="date" defaultValue={f.from} max={today} className="input mt-1" />
        </label>
        <label className="label">
          To
          <input name="to" type="date" defaultValue={f.to} max={today} className="input mt-1" />
        </label>
        <label className="label">
          Variety
          <select name="variety" defaultValue={f.variety} className="input mt-1 w-40">
            <option value="">All varieties</option>
            {(varieties ?? []).map((v) => (
              <option key={v.name}>{v.name}</option>
            ))}
          </select>
        </label>
        <label className="label">
          Location
          <select name="location" defaultValue={f.location} className="input mt-1 w-40">
            <option value="">All locations</option>
            {(locations ?? []).map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </label>
        <label className="label">
          Search
          <input name="q" defaultValue={q} className="input mt-1 w-44" placeholder="RST, vehicle or slip no." />
        </label>
        <button className="btn-primary">Apply</button>
        <Link href={`/purchase-slips?${filterQs(f, { from: today, to: today })}`} className="btn-secondary">
          Today
        </Link>
        {(f.from || f.to || f.variety || f.location || q) && (
          <Link href={`/purchase-slips?${filterQs({ ...f, from: "", to: "", variety: "", location: "", q: "" })}`} className="text-[13px] font-semibold text-accent underline">
            Clear filters
          </Link>
        )}
      </form>
      {rows.length > 0 && (
        <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            ["Slips", String(rows.length)],
            ["Net weight", `${qtl(rows.reduce((a, r) => a + Number(r.net_kg ?? 0), 0))} q`],
            ["Amount", `₹${rs(rows.reduce((a, r) => a + Number(r.amount ?? 0), 0))}`],
            ["Payable", `₹${rs(rows.reduce((a, r) => a + Number(r.net_payable ?? 0), 0))}`],
          ].map(([k, v]) => (
            <div key={k} className="card p-3">
              <p className="text-[12px] font-semibold text-muted">{k}</p>
              <p className="text-[18px] font-extrabold tabular-nums text-ink">{v}</p>
            </div>
          ))}
        </div>
      )}
      {groups.length > 0 && (
        <Card tone="#1f6b32" title="Send to brokers on WhatsApp" className="mb-5" actions={<Link href={listUrl} className="text-xs font-bold text-accent">Close</Link>}>
          <ul className="divide-y divide-line">
            {groups.map((g) => {
              const phone = waPhone(g.broker?.phone);
              return (
                <li key={g.key} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[13px]">
                  <span>
                    <b className="text-ink">{g.broker?.name ?? "No broker"}</b> · {phone ? `+${phone}` : <span className="text-danger">no mobile number</span>}
                    <span className="block text-muted">
                      {g.slips.length} slip{g.slips.length === 1 ? "" : "s"} (RST {g.slips.map((x) => x.rst).join(", ")}) · ₹{rs(g.slips.reduce((a, x) => a + Number(x.net_payable ?? 0), 0))}
                    </span>
                  </span>
                  {g.broker && (
                    <a
                      href={`/api/slips/whatsapp?ids=${g.slips.map((x) => x.id).join(",")}`}
                      target="_blank"
                      rel="noopener"
                      className={`btn-accent ${phone ? "" : "pointer-events-none opacity-50"}`}
                      aria-disabled={!phone}
                    >
                      <Send className="size-4" /> Send on WhatsApp
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="px-4 pb-3 text-[12px] text-muted">Each button opens WhatsApp with that broker&apos;s slips in one message; press Send in WhatsApp. Add missing numbers under Slip parameters → Brokers.</p>
        </Card>
      )}
      {missing.length > 0 && (
        <Card title={`Posted trucks without a slip (${missing.length})`} className="mb-5">
          <ul className="divide-y divide-line">
            {missing.map((m) => (
              <li key={m.id} className="flex items-center justify-between gap-3 px-4 py-2 text-[13px]">
                <span>
                  RST {m.weighbridge_tickets?.rst} · {m.weighbridge_tickets?.vehicle_no} · QC {m.pid}
                </span>
                <form action={buildSlip}>
                  <input type="hidden" name="qc_id" value={m.id} />
                  <button className="btn-secondary py-1">Build slip</button>
                </form>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Card>
        {rows.length === 0 ? (
          <Empty>No slips match. Slips appear when an unloading QC is posted.</Empty>
        ) : tab !== "pending" ? (
          <SlipTable
            rows={tableRows}
            detailQs={filterQs(f)}
            listUrl={listUrl}
            canPay={canEdit && tableRows.some((r) => r.status === "final")}
            canSend={canSend}
            banks={banks ?? []}
            modes={MODES}
            today={today}
            requestId={randomUUID()}
            pay={paySlips}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Slip</th>
                  <th>Date</th>
                  <th className="num">RST</th>
                  <th>Vehicle</th>
                  <th>Party / broker</th>
                  <th className="num">Net q</th>
                  <th className="num">Amount</th>
                  <th className="num">Deductions</th>
                  <th className="num">Payable</th>
                  <th>Status</th>
                  {tab === "pending" && <th>Fill in</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const pending = r.purchase_slip_lines.filter((l) => l.pending);
                  return (
                    <tr key={r.id}>
                      <td>
                        <Link href={`/purchase-slips/${r.id}?${filterQs(f)}`} className="font-semibold text-accent hover:underline">
                          {r.slip_no}
                        </Link>
                      </td>
                      <td className="whitespace-nowrap">{slipDate(r.slip_date)}</td>
                      <td className="num">{r.rst}</td>
                      <td className="whitespace-nowrap">{r.vehicle_no}</td>
                      <td>
                        <span className="block text-ink">{r.parties?.name ?? "—"}</span>
                        <span className="text-xs">{r.brokers?.name ?? ""}</span>
                      </td>
                      <td className="num">{qtl(r.net_kg)}</td>
                      <td className="num">{rs(r.amount)}</td>
                      <td className="num">{rs(r.total_deductions)}</td>
                      <td className="num font-semibold text-ink">
                        {r.rate_per_qtl == null ? <span className="text-[12px] font-bold text-danger">Rate missing</span> : rs(r.net_payable)}
                      </td>
                      <td>
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold capitalize ${STATUS_TONE[r.status]}`}>{r.status}</span>
                        {pending.length > 0 && (
                          <span className="ml-1 rounded-full bg-[#fdecec] px-2 py-0.5 text-[11px] font-bold text-[#a11a1a]">{pending.map((l) => l.label).join(", ")} pending</span>
                        )}
                      </td>
                      {tab === "pending" && (
                        <td className="min-w-56">
                          {pending
                            .filter((l) => mayEnter(l.code))
                            .map((l) =>
                              // Khad is a reading (e.g. 9%); the free band is applied in the database.
                              l.basis === "khad" ? (
                                <form key={l.id} action={setKhad} className="flex items-center gap-1.5">
                                  <input type="hidden" name="id" value={r.id} />
                                  <input type="hidden" name="back" value={href("pending")} />
                                  <input name="khad_pct" type="number" min="0" max="100" step="0.01" required className="input w-24" placeholder="Khad %" aria-label={`Khad reading for ${r.slip_no}`} />
                                  <button className="btn-accent py-1.5">Save</button>
                                </form>
                              ) : (
                                <form key={l.id} action={enterDeduction} className="flex items-center gap-1.5">
                                  <input type="hidden" name="id" value={r.id} />
                                  <input type="hidden" name="line_id" value={l.id} />
                                  <input type="hidden" name="back" value={href("pending")} />
                                  <input name="rate" type="number" min="0" step="0.001" required className="input w-24" placeholder={`${l.label} ${l.basis === "percent" ? "%" : ""}`} aria-label={`${l.label} for ${r.slip_no}`} />
                                  <button className="btn-accent py-1.5">Save</button>
                                </form>
                              ),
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
    </>
  );
}
