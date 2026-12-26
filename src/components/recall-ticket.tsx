"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export type PendingTicket = { id: string; rst: number; vehicle_no: string; first: string; kg: number; at: string };

const squash = (s: string) => s.replace(/[^a-z0-9]/gi, "").toUpperCase();

/**
 * F3: bring back a truck that has been weighed once. Enter (or a click) opens it on the weighing
 * screen with everything that was filled in the first time. Keep it outside the weighing form:
 * Enter here must never save a new ticket.
 */
export function RecallTicket({ tickets }: { tickets: PendingTicket[] }) {
  const router = useRouter();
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

  const needle = squash(q);
  // The exact RST comes first: "2" is RST 2 before RST 12.
  const exact = tickets.filter((t) => needle && (String(t.rst) === needle || squash(t.vehicle_no) === needle));
  const shown = [...exact, ...tickets.filter((t) => !exact.includes(t) && (!needle || squash(t.vehicle_no).includes(needle) || String(t.rst).includes(needle)))];
  const recall = (t: PendingTicket) => {
    setOpen(false);
    setQ("");
    router.push(`/weighbridge/capture?t=${t.id}`);
  };

  return (
    <div>
      <button type="button" className="btn-secondary" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        Recall truck for second weight (F3){tickets.length ? ` · ${tickets.length} waiting` : ""}
      </button>
      {open && (
        <div className="mt-2 rounded-lg border border-line bg-white p-3">
          <input
            autoFocus
            className="input"
            placeholder="RST or vehicle number, then Enter"
            aria-label="RST or vehicle number"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              const hit = exact.length === 1 ? exact[0] : shown.length === 1 ? shown[0] : undefined;
              if (hit) recall(hit);
            }}
          />
          {shown.length === 0 ? (
            <p className="mt-2 text-sm text-slate-500">{needle ? "No waiting truck with this number." : "No truck is waiting for a second weight."}</p>
          ) : (
            <ul className="mt-2 max-h-64 divide-y divide-slate-100 overflow-y-auto">
              {shown.map((t) => (
                <li key={t.id}>
                  <button type="button" onClick={() => recall(t)} className="flex w-full flex-wrap items-center gap-x-3 px-1 py-2 text-left text-sm hover:bg-slate-50">
                    <span className="font-semibold tabular-nums">RST {t.rst}</span>
                    <span className="font-semibold uppercase">{t.vehicle_no}</span>
                    <span className="text-slate-500">
                      {t.first} {(t.kg / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} q
                    </span>
                    <span className="ml-auto text-xs text-slate-500">{t.at}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
