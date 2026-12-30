import { InboxLink } from "@/components/inbox-link";
import Image from "next/image";
import Link from "next/link";
import { ArrowLeft, House, Search, Truck } from "lucide-react";
import { Flash } from "@/components/ui";
import { hasRole, requireModule } from "@/lib/auth";
import { loadingMessage, loadingVariancePct, type LoadingDetails } from "@/lib/dispatch";
import { waPhone } from "@/lib/slips";
import { Clock, OnlineStatus } from "@/app/floor/floor-client";
import { openSalesQc, saveSalesQc } from "./actions";
import { SalesForm, type Sauda } from "./sales-form";
import { CopyMessage } from "./copy-message";

export const dynamic = "force-dynamic";
export const metadata = { title: "Sales QC · SRS Factory" };

type SP = { q?: string; qc?: string; error?: string; notice?: string };
type Hit = {
  ticket_id: string;
  rst: number;
  vehicle_no: string;
  vehicle_type: string | null;
  gross_kg: number | null;
  tare_kg: number | null;
  net_kg: number | null;
  weighed_at: string;
  ticket_status: string;
  qc_id: string | null;
  qc_status: string | null;
  so_no: string | null;
  party: string | null;
};

const qText = (v: number | null | undefined) => (v == null ? "—" : `${(Number(v) / 100).toFixed(2)} q`);
const STATUS_TEXT: Record<string, string> = { draft: "QC draft", submitted: "Waiting for posting", posted: "Posted" };

/** Phone screen for the loading QC man: find the lorry, pick the sauda, record the readings and the loading weight. */
export default async function SalesQcPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("qc");
  const canEnter = hasRole(profile, ["admin", "qc_loading", "qc_head"]);

  let body: React.ReactNode;
  if (sp.qc) {
    const { data: qc } = await supabase.from("qc_outbound").select("*, weighbridge_tickets(*)").eq("id", sp.qc).maybeSingle();
    if (!qc) {
      body = <p className="rounded-2xl bg-white p-4 text-[15px]">This sales entry was not found.</p>;
    } else {
      const t = qc.weighbridge_tickets as Hit & { id: string; status: string; so_line_id: string | null };
      const editable = qc.status === "draft" && (qc.qc_user === profile.id || hasRole(profile, ["admin", "qc_head"]));
      const { data: line } = await supabase.from("qc_outbound_lines").select("*").eq("qc_id", qc.id).order("line_no").limit(1).maybeSingle();
      const { data: details } = await supabase.rpc("dispatch_loading_details", { p_qc: qc.id });
      const d = details as LoadingDetails | null;

      let form: React.ReactNode = null;
      if (editable) {
        const [locations, varieties, sos] = await Promise.all([
          supabase.from("locations").select("id, name").eq("active", true).order("name"),
          supabase.from("varieties").select("id, name").eq("active", true).order("name"),
          supabase
            .from("sales_orders")
            .select("id, so_no, parties(name), brokers(name), so_lines(id, line_no, variety_id, varieties(name))")
            .eq("status", "open")
            .order("created_at", { ascending: false })
            .limit(200),
        ]);
        type SoRow = {
          id: string;
          so_no: string;
          parties: { name: string } | null;
          brokers: { name: string } | null;
          so_lines: { id: string; line_no: number; variety_id: string; varieties: { name: string } | null }[];
        };
        const rows = (sos.data ?? []) as unknown as SoRow[];
        const { data: bal } = rows.length
          ? await supabase.from("so_line_balances").select("so_line_id, remaining_kg").in("so_id", rows.map((r) => r.id))
          : { data: [] as { so_line_id: string; remaining_kg: number }[] };
        const remaining = new Map((bal ?? []).map((b) => [b.so_line_id, Number(b.remaining_kg)]));

        const saudas: Sauda[] = rows.flatMap((r) =>
          r.so_lines.map((l) => ({
            so_line_id: l.id,
            so_no: r.so_no,
            label: `${r.so_no} · ${r.parties?.name ?? ""} · ${l.varieties?.name ?? ""}`,
            customer: r.parties?.name ?? "—",
            broker: r.brokers?.name ?? null,
            variety_id: l.variety_id,
            variety: l.varieties?.name ?? "—",
            remaining_kg: remaining.get(l.id) ?? null,
          })),
        );

        form = (
          <SalesForm
            id={qc.id}
            action={saveSalesQc}
            saudas={saudas}
            locations={locations.data ?? []}
            varieties={varieties.data ?? []}
            ticketNetKg={t.net_kg == null ? null : Number(t.net_kg)}
            initial={{
              // The SO picked at the weighbridge (Assign sauda) is filled in.
              so_line_id: line?.so_line_id ?? t.so_line_id ?? "",
              variety_id: line?.variety_id ?? "",
              location_id: qc.location_id ?? "",
              driver_name: qc.driver_name ?? "",
              driver_phone: qc.driver_phone ?? "",
              border: qc.border ?? "",
              bags: line ? String(line.bags) : "",
              bag_weight_kg: line ? String(line.bag_weight_kg) : "",
              moisture_pct: line?.moisture_pct == null ? "" : String(line.moisture_pct),
              broken_pct: line?.broken_pct == null ? "" : String(line.broken_pct),
              kett_value: line?.kett_value == null ? "" : String(line.kett_value),
              length_mm: line?.length_mm == null ? "" : String(line.length_mm),
              loading_weight_q: qc.loading_weight_kg == null ? "" : String(Number(qc.loading_weight_kg) / 100),
              notes: qc.notes ?? "",
            }}
          />
        );
      }

      const message = d && d.lines.length > 0 ? loadingMessage(d) : null;
      const variance = d ? loadingVariancePct(d) : null;
      const millPhone = waPhone(process.env.MILL_GROUP_PHONE);

      body = (
        <div className="space-y-5">
          <Link href="/sales-qc" className="inline-flex min-h-10 items-center gap-1 text-[14px] font-bold text-[#334155]">
            <ArrowLeft className="size-4" /> Find another lorry
          </Link>
          <section className="rounded-2xl bg-white p-4 shadow-sm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[12px] font-bold tracking-wide text-[#475569] uppercase">RST {t.rst}</p>
                <p className="text-[24px] font-extrabold">{t.vehicle_no}</p>
                <p className="text-[14px] text-[#475569]">{t.vehicle_type || "Vehicle type not recorded"}</p>
              </div>
              <span className="rounded-full bg-[#eef1f6] px-3 py-1 text-[12px] font-bold text-[#13284b]">{STATUS_TEXT[qc.status] ?? qc.status}</span>
            </div>
            <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
              {[
                ["Tare", t.tare_kg],
                ["Gross", t.gross_kg],
                ["Net", t.net_kg],
              ].map(([k, v]) => (
                <div key={k as string} className="rounded-xl bg-[#f6f7fa] p-2">
                  <dt className="text-[11px] font-bold text-[#475569] uppercase">{k}</dt>
                  <dd className="text-[15px] font-extrabold tabular-nums">{qText(v as number | null)}</dd>
                </div>
              ))}
            </dl>
            {t.net_kg == null && (
              <p className="mt-3 text-[13px] text-[#475569]">
                The lorry is weighed again after loading. The net weight appears then; record the loading weight below meanwhile.
              </p>
            )}
          </section>

          {message && (
            <section className="space-y-3 rounded-2xl bg-white p-4 shadow-sm">
              <h2 className="text-[16px] font-extrabold">Loading details for the mill group</h2>
              {variance != null && Math.abs(variance) > 1 && (
                <p className="rounded-xl bg-[#fdecec] p-3 text-[13px] font-semibold text-[#a11a1a]">
                  Loading weight is {variance > 0 ? "+" : ""}
                  {variance}% against the weighbridge net. Check before sending.
                </p>
              )}
              <pre className="overflow-x-auto rounded-xl bg-[#f6f7fa] p-3 text-[13px] whitespace-pre-wrap">{message}</pre>
              <div className="grid grid-cols-2 gap-2">
                <CopyMessage text={message} />
                <a
                  href={`https://wa.me/${millPhone ?? ""}?text=${encodeURIComponent(message)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="flex min-h-12 items-center justify-center rounded-xl bg-[#22813d] text-[15px] font-extrabold text-white"
                >
                  {millPhone ? "Send to mill group" : "Open in WhatsApp"}
                </a>
              </div>
              <p className="text-[12px] text-[#475569]">
                WhatsApp does not let a business number post into a group, so this opens the message ready to send or forward.
              </p>
            </section>
          )}

          {form ?? (
            <p className="rounded-2xl bg-white p-4 text-[15px] text-[#475569] shadow-sm">
              {qc.status === "draft"
                ? "This entry belongs to another QC operator."
                : qc.status === "posted"
                  ? "This entry is posted and can no longer be changed here."
                  : "This entry is sent for posting. If something is wrong, the QC head can return it to you."}
            </p>
          )}
        </div>
      );
    }
  } else {
    const { data } = await supabase.rpc("sales_qc_search", { p_query: sp.q ?? "" });
    const hits = (data ?? []) as Hit[];
    body = (
      <div className="space-y-4">
        <section className="space-y-2">
          <h2 className="text-[16px] font-extrabold">
            <span className="mr-1.5 text-[#c08a24]">01.</span>RST search
          </h2>
          <form className="flex gap-2" role="search">
            <input
              name="q"
              defaultValue={sp.q ?? ""}
              inputMode="search"
              placeholder="Search RST / SO / vehicle number…"
              className="input min-h-12 rounded-xl text-[16px]"
              aria-label="RST, SO or vehicle number"
            />
            <button className="flex min-h-12 items-center gap-1 rounded-xl bg-[#13284b] px-4 text-[15px] font-bold text-white">
              <Search className="size-4" /> Find
            </button>
          </form>
          <p className="text-[13px] text-[#475569]">Search and select the lorry being loaded.</p>
        </section>
        {hits.length === 0 && <p className="rounded-2xl bg-white p-4 text-[15px] text-[#475569]">No lorries found{sp.q ? ` for “${sp.q}”` : " waiting to load"}.</p>}
        <ul className="space-y-2">
          {hits.map((h) => (
            <li key={h.ticket_id}>
              <form action={openSalesQc}>
                <input type="hidden" name="ticket_id" value={h.ticket_id} />
                <input type="hidden" name="q" value={sp.q ?? ""} />
                <button
                  disabled={!canEnter}
                  className="flex w-full items-center gap-3 rounded-2xl bg-white p-4 text-left shadow-sm ring-[#c08a24] hover:ring-2 disabled:opacity-60"
                >
                  <Truck className="size-8 shrink-0 text-[#13284b]" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-bold text-[#475569]">RST {h.rst}</span>
                    <span className="block text-[18px] font-extrabold">{h.vehicle_no}</span>
                    <span className="block text-[13px] text-[#475569]">
                      {h.vehicle_type || "Type not recorded"} · Tare {qText(h.tare_kg)}
                      {h.party ? ` · ${h.party}` : ""}
                      {h.so_no ? ` · ${h.so_no}` : ""}
                    </span>
                  </span>
                  <span className="rounded-full bg-[#eef1f6] px-2.5 py-1 text-[11px] font-bold text-[#13284b]">
                    {h.qc_status ? (STATUS_TEXT[h.qc_status] ?? h.qc_status) : "New entry"}
                  </span>
                </button>
              </form>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="min-h-dvh bg-[#eef1f6] pb-10 text-[#0f1f3d]">
      <header className="sticky top-0 z-20 border-b border-[#d7dde8] bg-[#f8f6f1]/95 backdrop-blur">
        <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 py-2.5">
          <Link href="/qc" className="flex shrink-0 items-center gap-2" aria-label="Back to the ERP">
            <Image src="/logo-transparent.png" alt="" width={44} height={44} className="size-10 shrink-0 object-contain" />
          </Link>
          <div className="min-w-0 leading-tight">
            <h1 className="text-[18px] font-extrabold">Sales QC</h1>
            <p className="text-[11px] font-bold tracking-wide text-[#475569] uppercase">Quality control · loading entry</p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <span className="hidden sm:block">
              <Clock />
            </span>
            <OnlineStatus />
            <InboxLink />
            <Link href="/qc" className="inline-flex items-center gap-1 rounded-full border border-[#d7dde8] bg-white px-2.5 py-1 text-[12px] font-bold text-[#334155]">
              <House className="size-3.5" /> ERP
            </Link>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-4 pt-4">
        <Flash error={sp.error} notice={sp.notice} />
        {body}
      </main>
    </div>
  );
}
