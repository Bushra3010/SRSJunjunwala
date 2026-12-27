import { AccountsNav } from "@/components/accounts";
import { SaudaApprovalButtons, type SaudaChoice } from "@/components/sauda-approval-buttons";
import { BulkApprove, BulkTick } from "@/components/sauda-bulk-approve";
import { Badge, Card, Empty, Flash, Note, PageHeader } from "@/components/ui";
import { hasRole, requireModule } from "@/lib/auth";
import { dateTime, wt } from "@/lib/format";
import { SAUDA_APPROVERS } from "@/lib/roles";

export const metadata = { title: "Sauda approval · Accounts" };

type Row = {
  ticket_id: string;
  rst: number;
  vehicle_no: string;
  direction: "inbound" | "outbound";
  gross_kg: number | null;
  tare_kg: number | null;
  net_kg: number | null;
  weighed_at: string;
  line_id: string;
  order_no: string;
  more_orders: number;
  party: string | null;
  broker: string | null;
  variety: string | null;
  rate_per_qtl: number | null;
  remaining_kg: number | null;
  approved_at: string | null;
  approved_by: string | null;
  /** Both there once QC no longer waits for the sauda. */
  ticket_status?: string;
  qc_variety?: string | null;
};

/** QC found another variety than the sauda's: change the sauda, it cannot simply be approved. */
const mismatch = (r: Row) => !!r.qc_variety && !!r.variety && !r.qc_variety.split(", ").includes(r.variety);
const pickId = (r: Row) => `${r.ticket_id}:${r.line_id}`;

/** Every truck with a PO / SO. QC goes on meanwhile; its entry is posted once approved here. */
export default async function SaudaApprovalPage({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("accounts");
  const can = hasRole(profile, SAUDA_APPROVERS);
  const [waiting, done, pos, sos] = can
    ? await Promise.all([
        supabase.rpc("sauda_approvals", { p_done: false }),
        supabase.rpc("sauda_approvals", { p_done: true }),
        supabase.rpc("weighbridge_open_saudas", { p_direction: "inbound" }),
        supabase.rpc("weighbridge_open_saudas", { p_direction: "outbound" }),
      ])
    : [null, null, null, null];
  const choices = { poLines: (pos?.data ?? []) as SaudaChoice[], soLines: (sos?.data ?? []) as SaudaChoice[] };

  const table = (rows: Row[], approved: boolean) => (
    <div className="overflow-x-auto">
      <table className="table">
        <thead>
          <tr>
            {!approved && <th aria-label="Select" />}
            <th>Truck</th>
            <th>PO / SO</th>
            <th>Party and broker</th>
            <th>Variety and rate</th>
            <th className="num">Weight</th>
            <th className="sticky right-0 bg-white">{approved ? "Approved" : "Decision"}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.ticket_id}>
              {!approved && <td>{!mismatch(r) && <BulkTick id={pickId(r)} label={`Select RST ${r.rst}`} />}</td>}
              <td className="whitespace-nowrap">
                <b className="text-ink">RST {r.rst}</b> · {r.vehicle_no}
                <div className="text-[11px] text-muted">{dateTime(r.weighed_at)}</div>
              </td>
              <td className="whitespace-nowrap">
                <b className="text-ink">{r.order_no}</b>
                {r.more_orders > 0 && ` + ${r.more_orders} more`}
                <br />
                <Badge tone={r.direction === "inbound" ? "green" : "amber"}>{r.direction === "inbound" ? "Purchase" : "Sale"}</Badge>
              </td>
              <td>
                {r.party ?? "Party not known yet"}
                <div className="text-[11px] text-muted">{r.broker ?? "No broker"}</div>
              </td>
              <td>
                {r.variety ?? "—"}
                {r.qc_variety && r.qc_variety !== r.variety && <div className="text-[11px] font-bold text-red-700">QC found: {r.qc_variety}</div>}
                <div className="text-[11px] text-muted">{r.rate_per_qtl == null ? "Rate not set" : `₹ ${Number(r.rate_per_qtl).toLocaleString("en-IN")} / q`}</div>
              </td>
              <td className="num">
                {r.net_kg !== null ? `${wt(r.net_kg)} net` : `${wt(r.gross_kg ?? r.tare_kg)} ${r.gross_kg !== null ? "gross" : "tare"}`}
                <div className="text-[11px] text-muted">{wt(r.remaining_kg)} left on order</div>
              </td>
              <td className="sticky right-0 bg-white text-xs">
                {approved ? (
                  <>
                    {r.approved_by ?? "—"}
                    <div className="mb-1 text-muted">{r.approved_at ? dateTime(r.approved_at) : ""}</div>
                    {r.ticket_status === "posted" ? (
                      <span className="text-muted">{r.direction === "inbound" ? "Posted. Change its PO on the purchase slip." : "Posted."}</span>
                    ) : (
                      <SaudaApprovalButtons ticketId={r.ticket_id} lineId={r.line_id} rst={r.rst} direction={r.direction} {...choices} back="/accounts/sauda-approval" approved />
                    )}
                  </>
                ) : (
                  <SaudaApprovalButtons ticketId={r.ticket_id} lineId={r.line_id} rst={r.rst} direction={r.direction} {...choices} back="/accounts/sauda-approval" />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  const w = (waiting?.data ?? []) as Row[];
  const d = (done?.data ?? []) as Row[];

  return (
    <>
      <PageHeader
        title="Sauda approval"
        description="Trucks with their PO or SO. Check the order, party and rate, tick the right ones and approve them together, at any time of the day. If one is wrong, change it here. QC goes on meanwhile; stock and the purchase slip are made after you approve."
        crumbs={[{ label: "Accounts", href: "/accounts" }]}
      />
      <AccountsNav active="sauda-approval" />
      <Flash error={sp.error} notice={sp.notice} />
      {!can ? (
        <Note>Only the accountant, management or an administrator approves saudas.</Note>
      ) : waiting?.error ? (
        <Note>The approval list could not be loaded. The database change of 25 Dec may not be applied yet. ({waiting.error.message})</Note>
      ) : (
        <div className="space-y-6">
          <Card tone="#c08a24" title={`Waiting for approval (${w.length})`}>
            {w.length ? <BulkApprove ids={w.filter((r) => !mismatch(r)).map(pickId)}>{table(w, false)}</BulkApprove> : <Empty>No truck is waiting for approval.</Empty>}
          </Card>
          <Card title="Approved in the last 7 days">{d.length ? table(d, true) : <Empty>Nothing approved yet.</Empty>}</Card>
        </div>
      )}
    </>
  );
}
