"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

export type PendingTicket = { id: string; rst: number; vehicle_no: string; first: string; kg: number; at: string };

/** F3: bring back a truck that has been weighed once, to take its second weight. */
export function RecallTicket({ tickets }: { tickets: PendingTicket[] }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F3") {
        e.preventDefault();
        setOpen((v) => !v);
      } else if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const needle = q.replace(/\s/g, "").toUpperCase();
  const shown = tickets.filter((t) => !needle || t.vehicle_no.replace(/\s/g, "").toUpperCase().includes(needle) || String(t.rst).includes(needle));

  return (
    <div className="sm:col-span-2">
      <button type="button" className="btn-secondary" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        Recall truck for second weight (F3){tickets.length ? ` · ${tickets.length} waiting` : ""}
      </button>
      {open && (
        <div className="mt-2 rounded-lg border border-line p-3">
          <input autoFocus className="input" placeholder="Vehicle number or RST" value={q} onChange={(e) => setQ(e.target.value)} />
          {shown.length === 0 ? (
            <p className="mt-2 text-sm text-slate-500">No truck is waiting for a second weight.</p>
          ) : (
            <ul className="mt-2 max-h-64 divide-y divide-slate-100 overflow-y-auto">
              {shown.map((t) => (
                <li key={t.id}>
                  <Link href={`/weighbridge?id=${t.id}`} className="flex flex-wrap items-center gap-x-3 px-1 py-2 text-sm hover:bg-slate-50">
                    <span className="font-semibold tabular-nums">RST {t.rst}</span>
                    <span className="font-semibold uppercase">{t.vehicle_no}</span>
                    <span className="text-slate-500">
                      {t.first} {(t.kg / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} q
                    </span>
                    <span className="ml-auto text-xs text-slate-500">{t.at}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
