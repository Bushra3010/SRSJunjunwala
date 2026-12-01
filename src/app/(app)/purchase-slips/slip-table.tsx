"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useFormStatus } from "react-dom";
import { Send, Wallet } from "lucide-react";

export type SlipRow = {
  id: string;
  slip_no: string;
  date: string;
  rst: number;
  vehicle_no: string;
  party: string | null;
  broker: string | null;
  variety: string | null;
  location: string | null;
  net_kg: number;
  amount: number;
  deductions: number;
  payable: number;
  rate_missing: boolean;
  status: "draft" | "final" | "paid" | "cancelled";
  /** The truck came off a vehicle PO and the accountant has not approved that yet. */
  po_check: boolean;
  /** Why the slip is flagged for the accountant (over the PO), or null. */
  flag: string | null;
  pending: string[];
};

const inr = (n: number) => Math.round(n).toLocaleString("en-IN");
const q = (kg: number) => (kg / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const TONE: Record<SlipRow["status"], string> = {
  draft: "bg-[#fff4d6] text-[#7a5408]",
  final: "bg-[#e8f0fb] text-[#284f91]",
  paid: "bg-[#e6f5ec] text-[#14632f]",
  cancelled: "bg-gray-100 text-gray-500",
};

function PayButton({ n, total }: { n: number; total: number }) {
  const { pending } = useFormStatus();
  return (
    <button className="btn-accent min-h-10" disabled={pending || n === 0}>
      <Wallet className="size-4" /> {pending ? "Saving…" : `Payment done · ${n} slip${n === 1 ? "" : "s"} · ₹${inr(total)}`}
    </button>
  );
}

/**
 * Slips with checkboxes. Ticking shows the totals of the ticked slips; final slips can be marked
 * paid together (then sent to the brokers), any slip can be sent to its broker.
 */
export function SlipTable({
  rows,
  detailQs,
  listUrl,
  canPay,
  canSend,
  banks,
  modes,
  today,
  requestId,
  pay,
}: {
  rows: SlipRow[];
  detailQs: string;
  listUrl: string;
  canPay: boolean;
  canSend: boolean;
  banks: { id: string; name: string }[];
  modes: string[];
  today: string;
  requestId: string;
  pay: (fd: FormData) => Promise<void>;
}) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const selectable = rows.filter((r) => r.status !== "cancelled");
  const chosen = useMemo(() => rows.filter((r) => picked.has(r.id)), [rows, picked]);
  const payable = chosen.filter((r) => r.status === "final");
  const sum = (list: SlipRow[], k: "net_kg" | "amount" | "deductions" | "payable") => list.reduce((a, r) => a + r[k], 0);
  const all = selectable.length > 0 && selectable.every((r) => picked.has(r.id));
  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const showBox = canPay || canSend;
  const sendHref = (() => {
    const u = new URL(listUrl, "http://x");
    u.searchParams.set("send", chosen.map((r) => r.id).join(","));
    return u.pathname + u.search;
  })();

  return (
    <>
      <div className="overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              {showBox && (
                <th className="w-8">
                  <input
                    type="checkbox"
                    aria-label="Tick all"
                    checked={all}
                    onChange={() => setPicked(all ? new Set() : new Set(selectable.map((r) => r.id)))}
                    className="size-4 accent-[#1f6b32]"
                  />
                </th>
              )}
              <th>Slip</th>
              <th>Date</th>
              <th className="num">RST</th>
              <th>Vehicle</th>
              <th>Party / broker</th>
              <th>Variety · location</th>
              <th className="num">Net q</th>
              <th className="num">Amount</th>
              <th className="num">Deductions</th>
              <th className="num">Payable</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className={picked.has(r.id) ? "bg-[#f1faf4]" : ""}>
                {showBox && (
                  <td>
                    {r.status !== "cancelled" && (
                      <input type="checkbox" aria-label={`Tick ${r.slip_no}`} checked={picked.has(r.id)} onChange={() => toggle(r.id)} className="size-4 accent-[#1f6b32]" />
                    )}
                  </td>
                )}
                <td>
                  <Link href={`/purchase-slips/${r.id}${detailQs ? `?${detailQs}` : ""}`} className="font-semibold text-accent hover:underline">
                    {r.slip_no}
                  </Link>
                </td>
                <td className="whitespace-nowrap">{r.date}</td>
                <td className="num">{r.rst}</td>
                <td className="whitespace-nowrap">{r.vehicle_no}</td>
                <td>
                  <span className="block text-ink">{r.party ?? "—"}</span>
                  <span className="text-xs">{r.broker ?? ""}</span>
                </td>
                <td>
                  <span className="block text-ink">{r.variety ?? "—"}</span>
                  <span className="text-xs">{r.location ?? ""}</span>
                </td>
                <td className="num">{q(r.net_kg)}</td>
                <td className="num">{inr(r.amount)}</td>
                <td className="num">{inr(r.deductions)}</td>
                <td className="num font-semibold text-ink">{r.rate_missing ? <span className="text-[12px] font-bold text-danger">Rate missing</span> : inr(r.payable)}</td>
                <td>
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold capitalize ${TONE[r.status]}`}>{r.status}</span>
                  {r.po_check && <span className="ml-1 rounded-full bg-[#fff4d6] px-2 py-0.5 text-[11px] font-bold text-[#7a5408]">PO check</span>}
                  {r.flag && (
                    <span title={r.flag} className="ml-1 rounded-full bg-[#fdecec] px-2 py-0.5 text-[11px] font-bold text-[#a11a1a]">
                      Flagged: over PO
                    </span>
                  )}
                  {r.pending.length > 0 && (
                    <span className="ml-1 rounded-full bg-[#fdecec] px-2 py-0.5 text-[11px] font-bold text-[#a11a1a]">{r.pending.join(", ")} pending</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="font-bold text-ink">
              {showBox && <td />}
              <td colSpan={6}>Total · {rows.length} slips</td>
              <td className="num">{q(sum(rows, "net_kg"))}</td>
              <td className="num">{inr(sum(rows, "amount"))}</td>
              <td className="num">{inr(sum(rows, "deductions"))}</td>
              <td className="num">{inr(sum(rows, "payable"))}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>

      {chosen.length > 0 && (
        <div className="sticky bottom-0 z-10 border-t-2 border-[#1f6b32] bg-white p-4 shadow-[0_-4px_12px_rgba(0,0,0,0.06)]">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-[13px]">
            <b className="text-ink">{chosen.length} ticked</b>
            <span>
              Net <b className="text-ink">{q(sum(chosen, "net_kg"))} q</b>
            </span>
            <span>
              Amount <b className="text-ink">₹{inr(sum(chosen, "amount"))}</b>
            </span>
            <span>
              Payable <b className="text-ink">₹{inr(sum(chosen, "payable"))}</b>
            </span>
            <button type="button" className="ml-auto text-[12px] font-semibold text-accent underline" onClick={() => setPicked(new Set())}>
              Clear
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-end gap-3">
            {canPay && (
              <form action={pay} className="flex flex-wrap items-end gap-2">
                {payable.map((r) => (
                  <input key={r.id} type="hidden" name="ids" value={r.id} />
                ))}
                <input type="hidden" name="list" value={listUrl} />
                <input type="hidden" name="request_id" value={requestId} />
                <label className="label">
                  Mode
                  <select name="mode" className="input mt-1 w-28" defaultValue="RTGS">
                    {modes.map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                </label>
                <label className="label">
                  Date
                  <input name="paid_on" type="date" className="input mt-1" defaultValue={today} max={today} required />
                </label>
                <label className="label">
                  Bank
                  <select name="bank_account_id" className="input mt-1 w-40">
                    <option value="">— (cash)</option>
                    {banks.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="label">
                  UTR / cheque
                  <input name="reference" className="input mt-1 w-36" />
                </label>
                <PayButton n={payable.length} total={sum(payable, "payable")} />
              </form>
            )}
            {canSend && (
              <Link href={sendHref} className="btn-secondary min-h-10">
                <Send className="size-4" /> Send to brokers
              </Link>
            )}
          </div>
          {canPay && payable.length < chosen.length && (
            <p className="mt-2 text-[12px] text-muted">Only Final slips can be paid; {chosen.length - payable.length} ticked slip(s) are not final and are left out of the payment.</p>
          )}
        </div>
      )}
    </>
  );
}
