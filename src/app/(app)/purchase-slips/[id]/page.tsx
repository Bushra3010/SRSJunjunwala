import { randomUUID } from "node:crypto";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ExternalLink, MessageCircle, Send } from "lucide-react";
import { Card, Flash, Note, PageHeader } from "@/components/ui";
import { AdminDelete } from "@/components/admin-delete";
import { deleteSlip } from "@/lib/admin-delete-actions";
import { PrintButton } from "@/components/print-button";
import { SlipDocument, isPaddySlip, type SlipWeights } from "@/components/slip-document";
import { SlipPrintOptions } from "@/components/slip-print-options";
import { hasRole, requireModule } from "@/lib/auth";
import { ACCOUNT_EDITORS, SLIP_SENDERS, canOpen, rolesOf } from "@/lib/roles";
import { dateTime, todayIST } from "@/lib/format";
import { SLIP_SELECT, STATUS_TONE, rs, waPhone, type Slip, type SlipLine } from "@/lib/slips";
import { slipLink } from "@/lib/slips-server";
import { whatsappConfigured } from "@/lib/whatsapp";
import { approvePoDeduction, cancelSlip, enterDeduction, finalizeSlip, movePoDeduction, openWhatsApp, paySlip, rebuildSlip, saveSlip, sendSlipAuto, setKhad } from "../actions";
import { SlipEditor } from "../slip-editor";
import { ReviewNav } from "../review-nav";
import { VoiceNotes } from "@/components/voice-notes";
import { loadVoiceNotes } from "@/lib/qc-voice";
import { filterQs, querySlips, readFilters } from "@/lib/slips-list";

type PoDeduction = {
  alloc_id: string;
  po_line_id: string;
  po_no: string;
  rate_per_qtl: number | null;
  kg: number;
  po_kg: number;
  over_kg: number;
  vehicle_type: string | null;
  vehicles: number;
  vehicle_count: number | null;
  vehicles_used: number;
  needs_approval: boolean;
  approved_at: string | null;
  approved_by_name: string | null;
};
type PoChoice = {
  po_line_id: string;
  po_no: string;
  party: string | null;
  broker: string | null;
  rate_per_qtl: number | null;
  remaining_kg: number;
  vehicle_type: string | null;
  vehicle_count: number | null;
  vehicles_left: number | null;
};
const qt = (kg: number | string) => (Number(kg) / 100).toFixed(2);

export const metadata = { title: "Purchase slip · SRS Factory" };

const MODES = ["RTGS", "NEFT", "IMPS", "UPI", "Cheque", "Cash", "Other"];
const SEND_TEXT: Record<string, string> = { opened: "WhatsApp opened", sent: "Sent", failed: "Failed", not_configured: "Not set up" };

export default async function SlipPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("purchase-slips");
  const canEdit = hasRole(profile, ACCOUNT_EDITORS);
  const canSend = hasRole(profile, SLIP_SENDERS);

  const [{ data: slipRow }, { data: lineRows }, { data: sends }, { data: types }] = await Promise.all([
    supabase.from("purchase_slips").select(SLIP_SELECT + ", params, qc_id").eq("id", id).maybeSingle(),
    supabase.from("purchase_slip_lines").select("*").eq("slip_id", id).order("sort_order"),
    supabase.from("purchase_slip_sends").select("*").eq("slip_id", id).order("sent_at", { ascending: false }).limit(20),
    supabase.from("purchase_deduction_types").select("code, entered_later, entry_roles"),
  ]);
  if (!slipRow) notFound();
  const slip = slipRow as unknown as Slip & { params: Record<string, never> };
  const lines = (lineRows ?? []) as SlipLine[];
  const link = await slipLink(slip.share_token);
  const brokerPhone = waPhone(slip.brokers?.phone);

  // Later-entry deductions this person may fill in (Khad).
  const canEnter = (l: SlipLine) => {
    const t = (types ?? []).find((x) => x.code === l.code);
    if (slip.status === "cancelled" || slip.status === "paid") return false;
    if (l.basis === "dhalta") return false; // set by choosing received / returned in Edit slip
    if (canEdit) return !!t?.entered_later || l.pending;
    return slip.status === "draft" && !!t?.entered_later && rolesOf(profile).some((r) => (t.entry_roles as string[]).includes(r));
  };
  const laterLines = lines.filter((l) => canEnter(l));

  // The slip keeps the khad settings it was built with, so an older slip keeps its own band.
  const slipParams = (slip.params ?? {}) as Record<string, unknown>;
  const khadFree = Number(slipParams.khad_free_pct ?? 8);
  const khadPerPoint = Number(slipParams.khad_per_point ?? 1);

  if (sp.edit && canEdit && (slip.status === "draft" || slip.status === "final")) {
    const [parties, brokers, locations] = await Promise.all([
      supabase.from("parties").select("id, name").in("kind", ["supplier", "both"]).order("name"),
      supabase.from("brokers").select("id, name").order("name"),
      supabase.from("locations").select("id, name").order("name"),
    ]);
    return (
      <>
        <PageHeader title={`Edit ${slip.slip_no}`} description={`RST ${slip.rst} · ${slip.vehicle_no}`} crumbs={[{ label: "Purchase slips", href: "/purchase-slips" }, { label: slip.slip_no, href: `/purchase-slips/${id}` }]} />
        <Flash error={sp.error} notice={sp.notice} />
        {slip.status !== "draft" && (
          <div className="mb-4">
            <Note>This slip is {slip.status}. Saving makes revision {slip.revision + 1}; the old figures stay in the audit trail.</Note>
          </div>
        )}
        <Card title="Slip figures">
          <div className="p-4">
            <SlipEditor slip={slip} lines={lines} parties={parties.data ?? []} brokers={brokers.data ?? []} locations={locations.data ?? []} action={saveSlip} />
          </div>
        </Card>
      </>
    );
  }

  // Daily review: previous / next slip in the list this slip was opened from (same filters).
  const f = readFilters(sp);
  const fromList = !!(sp.tab || sp.from || sp.to || sp.variety || sp.location || sp.q);
  const qs = filterQs(f);
  const order = fromList ? await querySlips<{ id: string }>(supabase, f, "id, purchase_slip_lines(pending)") : [];
  const at = order.findIndex((x) => x.id === id);
  const go = (i: number) => (i >= 0 && i < order.length ? `/purchase-slips/${order[i]!.id}?${qs}` : null);
  const prevUrl = at >= 0 ? go(at - 1) : null;
  const nextUrl = at >= 0 ? go(at + 1) : null;
  const here = fromList ? `/purchase-slips/${id}?${qs}` : `/purchase-slips/${id}`;

  // Gross and tare for the receiving line on a paddy slip (left out when the ticket is not readable).
  const paddy = isPaddySlip(slip);
  const weights = paddy
    ? (((await supabase.from("qc_inbound").select("weighbridge_tickets(gross_kg, tare_kg)").eq("id", slip.qc_id).maybeSingle()).data as unknown as { weighbridge_tickets: SlipWeights | null } | null)?.weighbridge_tickets ?? null)
    : null;

  const voice = await loadVoiceNotes(supabase, slip.qc_id, profile.id);

  // How this truck came off its PO(s); a vehicle-PO deduction waits for the accountant.
  const [{ data: dedRaw }, { data: choiceRaw }] = await Promise.all([
    supabase.rpc("slip_po_deductions", { p_slip: id }),
    canEdit ? supabase.rpc("slip_po_choices", { p_slip: id }) : Promise.resolve({ data: [] }),
  ]);
  const deductions = (dedRaw ?? []) as PoDeduction[];
  // Other open PO lines this truck could be moved to (not the one(s) it is on).
  const choices = ((choiceRaw ?? []) as PoChoice[]).filter((c) => !deductions.some((d) => d.po_line_id === c.po_line_id));
  const waiting = deductions.some((d) => d.needs_approval && !d.approved_at);

  const banks = canEdit && slip.status === "final" ? ((await supabase.from("bank_accounts").select("id, name").eq("active", true).order("name")).data ?? []) : [];

  return (
    <>
      <PageHeader
        title={`Purchase slip ${slip.slip_no}`}
        description={`RST ${slip.rst} · ${slip.vehicle_no} · ${slip.parties?.name ?? "party not set"}`}
        crumbs={[{ label: "Purchase slips", href: "/purchase-slips" }]}
        actions={
          <>
            <span className={`rounded-full px-3 py-1 text-[12px] font-bold capitalize ${STATUS_TONE[slip.status]}`}>
              {slip.status}
              {slip.revision > 0 ? ` · rev ${slip.revision}` : ""}
            </span>
            {paddy ? <SlipPrintOptions /> : <PrintButton />}
            {canEdit && (slip.status === "draft" || slip.status === "final") && (
              <Link href={`/purchase-slips/${id}?edit=1`} className="btn-secondary">
                Edit slip
              </Link>
            )}
          </>
        }
      />
      <div className="no-print">
        <Flash error={sp.error} notice={sp.notice} />
      </div>
      {fromList && at >= 0 && <ReviewNav prev={prevUrl} next={nextUrl} list={`/purchase-slips?${qs}`} pos={at + 1} total={order.length} />}
      {slip.flagged && (slip.status === "draft" || slip.status === "final") && (
        <div role="alert" className="no-print mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-[13px] text-red-900">
          <b>Flagged: over the PO.</b> {slip.flag_reason}
          {canEdit && (
            <>
              {" "}
              <Link href={`/purchase-slips/${id}?edit=1`} className="font-semibold underline">
                Edit the rate
              </Link>
            </>
          )}
        </div>
      )}

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="card overflow-hidden">
          <SlipDocument slip={slip} lines={lines} weights={weights} />
        </div>

        <div className="no-print space-y-5">
          {laterLines.length > 0 && (
            <Card tone="#c08a24" title="Entered after unloading">
              <div className="space-y-3 p-4">
                {laterLines.map((l) =>
                  // Khad is a reading, not a rate: the free band and the per-point
                  // rate are applied in the database, so the slip keeps the reading.
                  l.basis === "khad" ? (
                    <form key={l.id} action={setKhad} className="grid grid-cols-[1fr_auto] items-end gap-2">
                      <input type="hidden" name="id" value={id} />
                      {slip.status !== "draft" && <input type="hidden" name="reason" value="Khad corrected" />}
                      <label className="label">
                        {l.label} reading %
                        {l.pending && <span className="ml-1 rounded bg-[#fdecec] px-1.5 text-[11px] text-[#a11a1a]">pending</span>}
                        <input
                          name="khad_pct"
                          type="number"
                          min="0"
                          max="100"
                          step="0.01"
                          required
                          className="input mt-1"
                          defaultValue={slip.khad_pct ?? ""}
                          placeholder="0 if none"
                        />
                      </label>
                      <button className="btn-accent">Save</button>
                      <p className="col-span-2 text-xs text-muted">
                        Up to {khadFree}% no deduction, then {khadPerPoint}% of the amount per point.
                        {slip.khad_pct != null && ` Reading ${slip.khad_pct}% → ${l.rate ?? 0}% = ₹${rs(l.amount)}.`}
                      </p>
                    </form>
                  ) : (
                    <form key={l.id} action={enterDeduction} className="grid grid-cols-[1fr_auto] items-end gap-2">
                      <input type="hidden" name="id" value={id} />
                      <input type="hidden" name="line_id" value={l.id} />
                      <label className="label">
                        {l.label} {l.basis === "percent" ? "%" : l.basis === "flat" ? "₹" : l.basis === "per_qtl" ? "₹ per q" : ""}
                        {l.pending && <span className="ml-1 rounded bg-[#fdecec] px-1.5 text-[11px] text-[#a11a1a]">pending</span>}
                        <input name="rate" type="number" min="0" step="0.001" required className="input mt-1" defaultValue={l.rate ?? ""} placeholder="0 if none" />
                      </label>
                      <button className="btn-accent">Save</button>
                    </form>
                  ),
                )}
                <p className="text-xs text-muted">Who may fill these in is set per deduction in Slip parameters.</p>
              </div>
            </Card>
          )}

          {slip.status === "draft" && slip.rate_per_qtl == null && (
            <Note>
              No rate per quintal yet (the truck had no sauda rate).{" "}
              {canEdit ? (
                <Link href={`/purchase-slips/${id}?edit=1`} className="font-semibold underline">
                  Enter the rate
                </Link>
              ) : (
                "The accountant enters it"
              )}
              {slip.bag_status == null ? " and choose whether the bags were received or returned." : "."}
            </Note>
          )}
          {deductions.length > 0 && (
            <Card tone={waiting ? "#c08a24" : undefined} title={deductions.length > 1 ? `PO deduction · ${deductions.length} POs` : "PO deduction"}>
              <table className="table text-[13px]">
                <thead>
                  <tr>
                    <th>PO</th>
                    <th className="num">Paid on</th>
                    <th className="num">Off the PO</th>
                  </tr>
                </thead>
                <tbody>
                  {deductions.map((d) => (
                    <tr key={d.alloc_id}>
                      <td>
                        <span className="font-semibold text-ink">{d.po_no}</span>
                        <span className="block text-[11px] text-muted">{d.rate_per_qtl == null ? "no rate" : `₹${d.rate_per_qtl}/q`}</span>
                      </td>
                      <td className="num">
                        {qt(d.kg)} q
                        {Number(d.over_kg) > 0 && (
                          <span className={`block text-[11px] font-bold ${slip.flagged ? "text-danger" : "text-muted"}`}>
                            {d.vehicle_type ? "no vehicle left" : `${qt(d.over_kg)} over the PO`}
                          </span>
                        )}
                      </td>
                      <td className="num">
                        {d.vehicle_type ? (
                          <>
                            1 {d.vehicle_type} · {qt(d.po_kg)} q
                            <span className="block text-[11px] text-muted">
                              {d.vehicles_used} of {d.vehicle_count} used
                            </span>
                          </>
                        ) : (
                          `${qt(d.po_kg)} q`
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="space-y-3 px-4 pb-4 text-[12px] text-muted">
                {deductions.some((d) => d.vehicle_type) ? (
                  <p>Booked by vehicle: the PO goes down by one vehicle and its estimate, not the actual weight. The slip pays the actual weight at the PO&apos;s rate.</p>
                ) : (
                  <p>The truck fills its POs in the order picked at the weighbridge; each part is charged at its PO&apos;s rate.</p>
                )}
                {waiting ? (
                  <p className="font-semibold text-amber-800">Awaiting your check: is this the right PO? The slip can be approved after this.</p>
                ) : (
                  deductions.some((d) => d.needs_approval && d.approved_at) && (
                    <p className="text-[#14632f]">
                      PO deduction approved{deductions.find((d) => d.approved_by_name)?.approved_by_name ? ` by ${deductions.find((d) => d.approved_by_name)!.approved_by_name}` : ""}.
                    </p>
                  )
                )}
                {canEdit && waiting && slip.status !== "cancelled" && (
                  <form action={approvePoDeduction}>
                    <input type="hidden" name="id" value={id} />
                    <input type="hidden" name="here" value={here} />
                    <button className="btn-primary w-full">Approve PO deduction</button>
                  </form>
                )}
                {canEdit && (slip.status === "draft" || slip.status === "final") && choices.length > 0 && (
                  <details>
                    <summary className="cursor-pointer font-semibold text-accent">Wrong PO? Move this truck to another PO</summary>
                    <form action={movePoDeduction} className="mt-2 space-y-2">
                      <input type="hidden" name="id" value={id} />
                      <input type="hidden" name="here" value={here} />
                      <select name="po_line_id" className="input" required defaultValue="">
                        <option value="" disabled>
                          Choose the PO…
                        </option>
                        {choices.map((c) => (
                          <option key={c.po_line_id} value={c.po_line_id}>
                            {c.po_no} · {c.broker ?? "no broker"} · {c.party ?? "party not known"} · ₹{c.rate_per_qtl ?? "—"} ·{" "}
                            {c.vehicle_type ? `${c.vehicles_left} of ${c.vehicle_count} ${c.vehicle_type} left` : `${qt(c.remaining_kg)} q left`}
                          </option>
                        ))}
                      </select>
                      <button className="btn-secondary w-full">Move to this PO</button>
                      <p>The rate and amount follow the new PO, and the PO balances update at once.</p>
                    </form>
                  </details>
                )}
              </div>
            </Card>
          )}
          {voice.length > 0 && <VoiceNotes qcId={slip.qc_id} notes={voice} canRecord={false} title={`Voice note from QC (${voice.length})`} />}
          {canEdit && slip.status === "draft" && slip.rate_per_qtl != null && (
            <Card title="Approve">
              <form action={finalizeSlip} className="space-y-3 p-4">
                <input type="hidden" name="id" value={id} />
                <input type="hidden" name="here" value={here} />
                {nextUrl && <input type="hidden" name="next" value={nextUrl} />}
                <p className="text-[13px] text-muted">
                  Check the figures, then approve. The slip moves to Final (to pay). It can still be edited (Edit slip); changes are kept as revisions.
                </p>
                {waiting && <p className="text-[13px] font-semibold text-amber-800">Approve the PO deduction above first.</p>}
                <button className="btn-primary w-full" disabled={waiting}>
                  Approve · ₹{rs(slip.net_payable)}
                  {nextUrl ? " · next slip" : ""}
                </button>
              </form>
            </Card>
          )}

          {canEdit && slip.status === "paid" && (
            <Note>Paid. To change this slip, cancel its payment under Accounts → Payments first; the slip then opens again.</Note>
          )}
          {canEdit && slip.status === "final" && (
            <Card tone="#1f6b32" title="Record payment">
              <form action={paySlip} className="grid gap-3 p-4">
                <input type="hidden" name="id" value={id} />
                <input type="hidden" name="request_id" value={randomUUID()} />
                <p className="text-[14px]">
                  Pay <b>₹{rs(slip.net_payable)}</b> to <b>{slip.parties?.name}</b>
                </p>
                <div className="grid grid-cols-2 gap-2">
                  <label className="label">
                    Mode
                    <select name="mode" className="input mt-1" defaultValue="RTGS">
                      {MODES.map((m) => (
                        <option key={m}>{m}</option>
                      ))}
                    </select>
                  </label>
                  <label className="label">
                    Date
                    <input name="paid_on" type="date" className="input mt-1" defaultValue={todayIST()} max={todayIST()} required />
                  </label>
                </div>
                <label className="label">
                  Bank account
                  <select name="bank_account_id" className="input mt-1">
                    <option value="">— (cash)</option>
                    {banks.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="label">
                  UTR / cheque no.
                  <input name="reference" className="input mt-1" />
                </label>
                <button className="btn-accent">Record payment</button>
                <p className="text-xs text-muted">The payment also appears under Accounts → Payments and goes to Tally.</p>
              </form>
            </Card>
          )}

          {canSend && slip.status !== "cancelled" && (
            <Card title="Send to broker">
              <div className="space-y-3 p-4">
                <p className="text-[13px]">
                  {slip.brokers ? (
                    <>
                      {slip.brokers.name} · {brokerPhone ? `+${brokerPhone}` : <span className="text-danger">no mobile number</span>}{" "}
                      <Link href="/purchase-slips/settings#brokers" className="text-accent underline">
                        change
                      </Link>
                    </>
                  ) : (
                    "No broker on this slip — type the number."
                  )}
                </p>
                {/* No target="_blank": React ignores it on a form with a server action and
                    warns in the console. openWhatsApp logs the send, then redirects this tab
                    to wa.me, which is what already happened. */}
                <form action={openWhatsApp} className="flex gap-2">
                  <input type="hidden" name="id" value={id} />
                  <input name="phone" className="input" inputMode="tel" defaultValue={brokerPhone ? brokerPhone.slice(2) : ""} placeholder="Mobile number" aria-label="WhatsApp number" />
                  <button className="btn-accent shrink-0">
                    <MessageCircle className="size-4" /> WhatsApp
                  </button>
                </form>
                <form action={sendSlipAuto}>
                  <input type="hidden" name="id" value={id} />
                  <button className="btn-secondary w-full" disabled={!whatsappConfigured() || !brokerPhone}>
                    <Send className="size-4" /> Send automatically now
                  </button>
                </form>
                {!whatsappConfigured() && <p className="text-xs text-muted">Automatic sending needs the WhatsApp Business API to be connected (see Slip parameters).</p>}
                <a href={link} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[13px] text-accent underline">
                  <ExternalLink className="size-3.5" /> Slip link the broker receives
                </a>
                {(sends ?? []).length > 0 && (
                  <ul className="divide-y divide-line border-t border-line pt-2 text-[12px]">
                    {(sends ?? []).map((s) => (
                      <li key={s.id} className="py-1.5">
                        <b>{s.channel === "whatsapp_auto" ? "Automatic" : "Manual"}</b> · {SEND_TEXT[s.status] ?? s.status}
                        {s.to_phone ? ` · +${s.to_phone}` : ""} · {dateTime(s.sent_at)}
                        {s.detail && <span className="block text-muted">{s.detail}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </Card>
          )}

          {canEdit && slip.status !== "cancelled" && slip.status !== "paid" && (
            <details className="card p-4">
              <summary className="cursor-pointer text-[13px] font-semibold text-danger">Cancel this slip</summary>
              <form action={cancelSlip} className="mt-3 space-y-2">
                <input type="hidden" name="id" value={id} />
                <input name="reason" required className="input" placeholder="Reason" />
                <button className="btn-danger">Cancel slip</button>
              </form>
            </details>
          )}
          {profile.role === "admin" && (
            <AdminDelete
              action={deleteSlip}
              id={id}
              label={slip.slip_no}
              what={`this slip${slip.payment_id ? " and its payment" : ""}. The QC and the truck stay, and the slip can be built again from Purchase slips`}
              back="/purchase-slips"
              here={`/purchase-slips/${id}`}
            />
          )}
          {canEdit && slip.status === "cancelled" && (
            <form action={rebuildSlip} className="card space-y-2 p-4">
              <input type="hidden" name="id" value={id} />
              <input type="hidden" name="qc_id" value={slip.qc_id} />
              <p className="text-[13px] text-muted">Cancelled: {slip.cancel_reason}</p>
              <button className="btn-secondary">Build a new slip from the QC</button>
            </form>
          )}
          <p className="text-xs text-muted">
            {canOpen(profile, "qc") && (
              <>
                <Link href={`/qc/inbound/${slip.qc_id}`} className="underline">
                  QC record
                </Link>{" "}
                ·{" "}
              </>
            )}
            made {dateTime(slip.created_at)} · updated {dateTime(slip.updated_at)}
          </p>
        </div>
      </div>
    </>
  );
}
