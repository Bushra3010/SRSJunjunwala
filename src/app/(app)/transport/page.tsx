import Link from "next/link";
import { AlertTriangle, Route, Truck } from "lucide-react";
import { Badge, Card, Empty, Field, Flash, Note, PageHeader, Tabs } from "@/components/ui";
import { hasRole, requireModule } from "@/lib/auth";
import { date, dateTime, wt } from "@/lib/format";
import { saveTrip, toggleTrip } from "./actions";
import { Tick } from "./tick";

export const dynamic = "force-dynamic";
export const metadata = { title: "Transport · SRS Factory" };

type Trip = {
  id: string;
  pid: string;
  rst: number;
  vehicle_no: string;
  vehicle_type: string | null;
  driver_name: string | null;
  driver_phone: string | null;
  variety: string | null;
  bags: number | null;
  net_kg: number | null;
  dispatched_at: string;
  so_no: string | null;
  customer: string | null;
  broker: string | null;
  from_place: string | null;
  to_place: string | null;
  transporter: string | null;
  freight_amount: number | null;
  freight_rate_per_qtl: number | null;
  tds_pct: number | null;
  tds_amount: number | null;
  freight_payable: number | null;
  eta_days: number | null;
  expected_on: string | null;
  notes: string | null;
  unloaded: boolean;
  unloaded_on: string | null;
  unloaded_by_name: string | null;
  freight_paid: boolean;
  freight_paid_at: string | null;
  freight_paid_by_name: string | null;
  payment_received: boolean;
  payment_received_at: string | null;
  payment_received_by_name: string | null;
  cancelled: boolean;
  cancel_reason: string | null;
  trip_status: "in_transit" | "overdue" | "unloaded" | "closed" | "cancelled";
  days_overdue: number;
};

const TABS = ["all", "not_unloaded", "overdue", "in_transit", "no_eta", "unloaded", "closed", "cancelled"] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, string> = {
  all: "All",
  not_unloaded: "Not unloaded",
  overdue: "Overdue",
  in_transit: "On the way",
  no_eta: "ETA not set",
  unloaded: "Unloaded",
  closed: "Closed",
  cancelled: "Cancelled",
};
const inTab = (t: Trip, tab: Tab) =>
  tab === "all"
    ? t.trip_status !== "cancelled"
    : tab === "not_unloaded"
      ? !t.cancelled && !t.unloaded // on the way, overdue or ETA not set
      : tab === "no_eta"
        ? !t.cancelled && !t.unloaded && t.eta_days == null
        : t.trip_status === tab;

const STATUS: Record<Trip["trip_status"], { label: string; tone: "green" | "amber" | "red" | "navy" | "slate" }> = {
  in_transit: { label: "On the way", tone: "navy" },
  overdue: { label: "Overdue", tone: "red" },
  unloaded: { label: "Unloaded", tone: "amber" },
  closed: { label: "Closed", tone: "green" },
  cancelled: { label: "Cancelled", tone: "slate" },
};
const rupees = (n: number | null) => (n == null ? "—" : `₹${Number(n).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`);

/**
 * Transport: every posted sales dispatch, tracked to its destination. The team fills in the
 * route and the days to reach; past the expected date a truck not marked unloaded is
 * Overdue. Three ticks per truck: Unloaded, Freight paid, Payment received.
 */
export default async function TransportPage({ searchParams }: { searchParams: Promise<{ tab?: string; id?: string; q?: string; error?: string; notice?: string }> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("transport");
  const canEdit = hasRole(profile, ["admin", "management", "commercial", "accountant"]);
  const tab: Tab = (TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as Tab) : "all";
  const q = (sp.q ?? "").trim().toUpperCase().replace(/\s/g, "");

  const { data } = await supabase.from("transport_trip_list").select("*").order("dispatched_at", { ascending: false }).limit(500);
  const all = ((data ?? []) as Trip[]).filter(
    (t) => !q || t.vehicle_no.replace(/\s/g, "").toUpperCase().includes(q) || String(t.rst) === q || t.pid.toUpperCase() === q || (t.customer ?? "").toUpperCase().includes(q) || (t.to_place ?? "").toUpperCase().includes(q),
  );
  const count = (k: Tab) => all.filter((t) => inTab(t, k)).length;
  const rows = all.filter((t) => inTab(t, tab)).sort((a, b) => (tab === "overdue" || tab === "not_unloaded" ? b.days_overdue - a.days_overdue : 0));
  const sel = sp.id ? ((data ?? []) as Trip[]).find((t) => t.id === sp.id) : undefined;
  const qs = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    const m = { tab: tab === "all" ? undefined : tab, q: sp.q, ...patch };
    Object.entries(m).forEach(([k, v]) => v && p.set(k, v));
    const s = p.toString();
    return `/transport${s ? `?${s}` : ""}`;
  };
  const here = qs({ id: sp.id });
  const overdue = count("overdue");

  return (
    <>
      <PageHeader
        title="Transport"
        description="Every sales dispatch, tracked to its destination. Fill in the route and the days to reach; a truck past its expected date that is not marked unloaded shows as Overdue."
      />
      <Flash error={sp.error} notice={sp.notice} />
      {overdue > 0 && tab !== "overdue" && (
        <Link href={qs({ tab: "overdue", id: undefined })} className="mb-4 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-[13px] font-semibold text-red-900 hover:bg-red-100">
          <AlertTriangle className="size-4 shrink-0" />
          {overdue} truck{overdue === 1 ? " is" : "s are"} past the expected date and not marked unloaded. Check with the driver or the party, then tick Unloaded.
        </Link>
      )}
      <div className="mb-1 flex flex-wrap items-center justify-between gap-3">
        <Tabs
          active={tab}
          tabs={TABS.map((k) => ({
            key: k,
            href: qs({ tab: k === "all" ? undefined : k, id: undefined }),
            label: (
              <>
                {TAB_LABEL[k]}
                {k !== "all" && count(k) > 0 && <span className={`ml-1 rounded-full px-1.5 text-[11px] ${k === "overdue" ? "bg-red-600 text-white" : "bg-black/10"}`}>{count(k)}</span>}
              </>
            ),
          }))}
        />
        <form className="mb-5 flex gap-2">
          {tab !== "all" && <input type="hidden" name="tab" value={tab} />}
          <input name="q" defaultValue={sp.q ?? ""} placeholder="Vehicle, RST, customer, place" className="input w-56" aria-label="Search trips" />
          <button className="btn-secondary">Search</button>
        </form>
      </div>

      <div className={sel ? "grid gap-6 xl:grid-cols-[minmax(0,1fr)_400px]" : ""}>
        <Card>
          {rows.length === 0 ? (
            <Empty>
              {all.length === 0 ? "No dispatches yet. A truck appears here automatically when its sales dispatch is posted." : `No trucks under ${TAB_LABEL[tab]}.`}
            </Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>Trip</th>
                    <th>Vehicle</th>
                    <th>Customer</th>
                    <th>Route</th>
                    <th>Expected</th>
                    <th className="text-center">Unloaded</th>
                    <th className="text-center">Freight paid</th>
                    <th className="text-center">Payment recd.</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((t) => {
                    const st = STATUS[t.trip_status];
                    const editable = canEdit && !t.cancelled;
                    const tick = (field: "unloaded" | "freight_paid" | "payment_received", on: boolean, label: string) =>
                      editable ? (
                        <Tick id={t.id} pid={t.pid} field={field} checked={on} label={`${label}: ${t.pid} ${t.vehicle_no}`} here={here} action={toggleTrip} />
                      ) : (
                        <span aria-label={on ? "yes" : "no"}>{on ? "✓" : "—"}</span>
                      );
                    return (
                      <tr key={t.id} className={sel?.id === t.id ? "bg-[#f1faf4]" : t.trip_status === "overdue" ? "bg-red-50/60" : ""}>
                        <td>
                          <Link href={qs({ id: t.id })} className="font-semibold text-accent hover:underline">
                            {t.pid}
                          </Link>
                          <span className="block text-xs text-muted">{date(t.dispatched_at)}</span>
                        </td>
                        <td>
                          <span className="block font-semibold text-ink">{t.vehicle_no}</span>
                          <span className="text-xs">
                            RST {t.rst}
                            {t.vehicle_type ? ` · ${t.vehicle_type}` : ""} · {wt(t.net_kg)}
                          </span>
                        </td>
                        <td>
                          <span className="block text-ink">{t.customer ?? "—"}</span>
                          <span className="text-xs">{[t.so_no, t.broker].filter(Boolean).join(" · ")}</span>
                        </td>
                        <td>
                          {t.to_place ? (
                            <>
                              <span className="block text-ink">
                                {t.from_place ?? "—"} → {t.to_place}
                              </span>
                              <span className="text-xs">{t.transporter ?? ""}</span>
                            </>
                          ) : (
                            <Link href={qs({ id: t.id })} className="text-xs font-semibold text-accent underline">
                              Set route
                            </Link>
                          )}
                        </td>
                        <td>
                          <Badge tone={st.tone}>{t.trip_status === "overdue" ? `${t.days_overdue} day${t.days_overdue === 1 ? "" : "s"} overdue` : st.label}</Badge>
                          <span className="block text-xs">
                            {t.unloaded ? `Unloaded ${date(t.unloaded_on)}` : t.expected_on ? `By ${date(t.expected_on)}` : t.cancelled ? "" : "ETA not set"}
                          </span>
                        </td>
                        <td className="text-center">{tick("unloaded", t.unloaded, "Unloaded")}</td>
                        <td className="text-center">{tick("freight_paid", t.freight_paid, "Freight paid")}</td>
                        <td className="text-center">{tick("payment_received", t.payment_received, "Payment received")}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        {sel && (
          <Card
            tone={sel.trip_status === "overdue" ? "#d10b0b" : "#c08a24"}
            title={
              <span className="flex items-center gap-2">
                <Truck className="size-4" /> {sel.pid} · {sel.vehicle_no}
              </span>
            }
            actions={
              <Link href={qs({ id: undefined })} className="text-[12px] font-semibold text-accent underline">
                Close
              </Link>
            }
          >
            <div className="space-y-5 p-4">
              <dl className="grid grid-cols-2 gap-3 text-[13px]">
                <Field label="Dispatched">{dateTime(sel.dispatched_at)}</Field>
                <Field label="RST">{sel.rst}</Field>
                <Field label="Customer">{sel.customer ?? "—"}</Field>
                <Field label="SO / broker">{[sel.so_no, sel.broker].filter(Boolean).join(" · ") || "—"}</Field>
                <Field label="Load">
                  {wt(sel.net_kg)}
                  {sel.bags ? ` · ${sel.bags} bags` : ""}
                </Field>
                <Field label="Variety">{sel.variety ?? "—"}</Field>
              </dl>
              {sel.cancelled ? (
                <Note>Cancelled: {sel.cancel_reason}</Note>
              ) : canEdit ? (
                <form action={saveTrip} className="space-y-3">
                  <input type="hidden" name="id" value={sel.id} />
                  <input type="hidden" name="pid" value={sel.pid} />
                  <input type="hidden" name="here" value={here} />
                  <div className="grid grid-cols-2 gap-3">
                    <label className="label">
                      From
                      <input name="from_place" className="input mt-1" defaultValue={sel.from_place ?? "Barabanki"} />
                    </label>
                    <label className="label">
                      To
                      <input name="to_place" className="input mt-1" defaultValue={sel.to_place ?? ""} placeholder="e.g. Gandhidham" />
                    </label>
                    <label className="label">
                      Days to reach
                      <input name="eta_days" type="number" min="0" max="60" step="1" className="input mt-1" defaultValue={sel.eta_days ?? ""} />
                    </label>
                    <div className="label">
                      Expected by
                      <p className="mt-2 font-semibold text-ink">{sel.expected_on ? date(sel.expected_on) : "—"}</p>
                    </div>
                    <label className="label">
                      Transporter
                      <input name="transporter" className="input mt-1" defaultValue={sel.transporter ?? ""} />
                    </label>
                    <label className="label">
                      Freight (₹ / quintal)
                      <input name="freight_rate_per_qtl" type="number" min="0" step="0.01" className="input mt-1" defaultValue={sel.freight_rate_per_qtl ?? ""} />
                    </label>
                    <FreightSum t={sel} className="col-span-2" />
                    <label className="label">
                      Driver
                      <input name="driver_name" className="input mt-1" defaultValue={sel.driver_name ?? ""} />
                    </label>
                    <label className="label">
                      Driver mobile
                      <input name="driver_phone" className="input mt-1" inputMode="tel" defaultValue={sel.driver_phone ?? ""} />
                    </label>
                    {sel.unloaded && (
                      <label className="label col-span-2">
                        Unloaded on
                        <input name="unloaded_on" type="date" className="input mt-1" defaultValue={sel.unloaded_on ?? ""} />
                      </label>
                    )}
                  </div>
                  <label className="label">
                    Notes
                    <textarea name="notes" rows={2} className="input mt-1" defaultValue={sel.notes ?? ""} />
                  </label>
                  <button className="btn-primary w-full">Save</button>
                </form>
              ) : (
                <dl className="grid grid-cols-2 gap-3 text-[13px]">
                  <Field label="Route">{sel.to_place ? `${sel.from_place ?? "—"} → ${sel.to_place}` : "—"}</Field>
                  <Field label="Expected by">{date(sel.expected_on)}</Field>
                  <Field label="Transporter">{sel.transporter ?? "—"}</Field>
                  <Field label="Freight / quintal">{sel.freight_rate_per_qtl == null ? "—" : `₹${Number(sel.freight_rate_per_qtl)}`}</Field>
                  <FreightSum t={sel} className="col-span-2" />
                </dl>
              )}
              <ul className="space-y-1 border-t border-line pt-3 text-[12px] text-muted">
                <li>
                  <b className="text-ink">Unloaded:</b> {sel.unloaded ? `yes, ${date(sel.unloaded_on)}${sel.unloaded_by_name ? ` (ticked by ${sel.unloaded_by_name})` : ""}` : "not yet"}
                </li>
                <li>
                  <b className="text-ink">Freight paid:</b> {sel.freight_paid ? `yes${sel.freight_paid_by_name ? `, ${sel.freight_paid_by_name}` : ""} · ${dateTime(sel.freight_paid_at)}` : "not yet"}
                </li>
                <li>
                  <b className="text-ink">Payment received:</b>{" "}
                  {sel.payment_received ? `yes${sel.payment_received_by_name ? `, ${sel.payment_received_by_name}` : ""} · ${dateTime(sel.payment_received_at)}` : "not yet"}
                </li>
              </ul>
            </div>
          </Card>
        )}
      </div>
      {!sel && all.length > 0 && (
        <p className="mt-3 flex items-center gap-1.5 text-[12px] text-muted">
          <Route className="size-3.5" /> Click a trip number to set the route, days to reach, transporter and freight.
        </p>
      )}
    </>
  );
}

/** Freight = rate x net weight; 1% TDS held back; the rest is paid to the transporter. */
function FreightSum({ t, className = "" }: { t: Trip; className?: string }) {
  if (t.freight_amount == null) return null;
  const q = t.net_kg == null ? null : Number(t.net_kg) / 100;
  return (
    <div className={`rounded-lg border border-line bg-[#fffaf0] p-3 text-[12px] ${className}`}>
      <div className="flex justify-between">
        <span>Freight{t.freight_rate_per_qtl != null && q != null ? ` (${q.toFixed(2)} q × ₹${Number(t.freight_rate_per_qtl)})` : ""}</span>
        <b>{rupees(t.freight_amount)}</b>
      </div>
      <div className="flex justify-between text-red-700">
        <span>TDS {Number(t.tds_pct ?? 0)}%</span>
        <b>− {rupees(t.tds_amount)}</b>
      </div>
      <div className="mt-1 flex justify-between border-t border-line pt-1 text-ink">
        <span>Payable to transporter</span>
        <b>{rupees(t.freight_payable)}</b>
      </div>
    </div>
  );
}
