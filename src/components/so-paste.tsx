"use client";

import { useState } from "react";
import { ClipboardPaste } from "lucide-react";
import type { Option, Variety } from "@/lib/types";
import { parseSoText, type SoParse } from "@/lib/so-paste";
import { OrderForm } from "@/components/order-form";

/**
 * New sales order with a "paste the sauda" box above the usual form. Pasting only fills the
 * form; the order is saved by the form's own button after the person has checked it.
 */
export function SalesOrderEntry({ parties, brokers, varieties, action }: { parties: Option[]; brokers: Option[]; varieties: Variety[]; action: (fd: FormData) => Promise<void> }) {
  const [text, setText] = useState("");
  const [parsed, setParsed] = useState<SoParse | null>(null);
  const [round, setRound] = useState(0);

  const read = () => {
    if (!text.trim()) return;
    setParsed(parseSoText(text, { parties, brokers, varieties }));
    setRound((n) => n + 1);
  };
  const clear = () => {
    setText("");
    setParsed(null);
    setRound((n) => n + 1);
  };

  return (
    <>
      <div className="border-b border-slate-200 p-5">
        <label className="label flex items-center gap-1.5" htmlFor="so_paste">
          <ClipboardPaste className="size-4" /> Paste the sauda / SO message (optional)
        </label>
        <textarea
          id="so_paste"
          rows={5}
          className="input mt-1 font-mono text-[13px]"
          placeholder={"Party: Suryansh Enterprise\nQuality: Hybrid 6.8 mm, Qty 420 qtl, Rate 4621\nF.O.R Karnal, Packing 50 kg, CD 2% 1 day, Brokerage 1%\nMoisture 13.5, Daane 300, Kett 32, Loading from 21 Dec"}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button type="button" className="btn-secondary" onClick={read} disabled={!text.trim()}>
            Fill the form from this text
          </button>
          {parsed && (
            <button type="button" className="btn-secondary" onClick={clear}>
              Clear
            </button>
          )}
          <span className="text-[12px] text-slate-500">Nothing is saved until you press Create below. Or skip this and type the order by hand.</span>
        </div>
        {parsed && (
          <div className="mt-3 grid gap-3 sm:grid-cols-2" role="status">
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-[13px]">
              <p className="font-semibold text-emerald-900">Filled in ({parsed.understood.length}) — please check</p>
              {parsed.understood.length ? (
                <ul className="mt-1 space-y-0.5">
                  {parsed.understood.map((u, i) => (
                    <li key={i}>
                      <span className="text-slate-500">{u.label}:</span> <b>{u.value}</b>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1 text-slate-600">Nothing could be read from this text. Please fill the form by hand.</p>
              )}
            </div>
            {parsed.unknown.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-[13px]">
                <p className="font-semibold text-amber-900">Not understood — kept in Notes</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {parsed.unknown.map((u, i) => (
                    <li key={i}>{u}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
      <OrderForm key={round} kind="sales" parties={parties} brokers={brokers} varieties={varieties} action={action} prefill={parsed?.prefill} />
    </>
  );
}
