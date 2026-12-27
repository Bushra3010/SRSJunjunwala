"use client";

import { createContext, useContext, useState } from "react";
import { useFormStatus } from "react-dom";
import { approveSaudas } from "@/lib/sauda-approval-actions";

const Picks = createContext<{ picked: string[]; toggle: (id: string) => void }>({ picked: [], toggle: () => {} });

function Go({ count }: { count: number }) {
  const { pending } = useFormStatus();
  return (
    <button className="btn-primary" disabled={!count || pending}>
      {pending ? "Approving…" : `Approve selected (${count})`}
    </button>
  );
}

/** Tick trucks in the list and approve them together. `ids` are the ones that can be ticked. */
export function BulkApprove({ ids, children }: { ids: string[]; children: React.ReactNode }) {
  const [chosen, setChosen] = useState<string[]>([]);
  // A truck approved or changed meanwhile is no longer in the list.
  const picked = chosen.filter((id) => ids.includes(id));
  const all = ids.length > 0 && picked.length === ids.length;
  const toggle = (id: string) => setChosen(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  return (
    <Picks.Provider value={{ picked, toggle }}>
      <form action={approveSaudas} className="flex flex-wrap items-center gap-4 border-b border-line px-5 py-3">
        {picked.map((id) => (
          <input key={id} type="hidden" name="pick" value={id} />
        ))}
        <label className="flex cursor-pointer items-center gap-2 text-[13px] font-semibold text-ink">
          <input type="checkbox" className="size-5 accent-[#1f6b32]" checked={all} disabled={!ids.length} onChange={() => setChosen(all ? [] : ids)} />
          Select all
        </label>
        <Go count={picked.length} />
      </form>
      {children}
    </Picks.Provider>
  );
}

export function BulkTick({ id, label }: { id: string; label: string }) {
  const { picked, toggle } = useContext(Picks);
  return <input type="checkbox" className="size-5 cursor-pointer accent-[#1f6b32]" aria-label={label} checked={picked.includes(id)} onChange={() => toggle(id)} />;
}
