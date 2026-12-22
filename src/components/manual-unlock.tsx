"use client";

import { useState, useTransition } from "react";
import { LockKeyhole, LockKeyholeOpen } from "lucide-react";
import { MANUAL_UNLOCK_EVENT } from "@/lib/weighing-charges";

/**
 * Weights come from the weighbridge. Typing one by hand is allowed only after an
 * administrator signs in here with their own email and password. The unlock lasts
 * for this page only; the next ticket is locked again.
 */
export function ManualUnlock({
  verify,
  defaultEmail = "",
}: {
  verify: (email: string, password: string) => Promise<{ ok: boolean; error?: string; name?: string }>;
  defaultEmail?: string;
}) {
  const [show, setShow] = useState(false);
  const [email, setEmail] = useState(defaultEmail);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [by, setBy] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const submit = () => {
    if (!email.trim() || !password) return setError("Enter the administrator's email and password");
    setError("");
    start(async () => {
      const r = await verify(email.trim(), password);
      setPassword("");
      if (!r.ok) return setError(r.error ?? "Not unlocked");
      setBy(r.name || email.trim());
      window.dispatchEvent(new Event(MANUAL_UNLOCK_EVENT));
    });
  };
  // Enter inside these boxes must not save the ticket form around them.
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  };

  if (by) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[13px] text-amber-900 sm:col-span-2">
        <LockKeyholeOpen className="size-4 shrink-0" />
        Manual entry unlocked by {by} for this ticket.
        <input type="hidden" name="manual_by" value={by} />
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-slate-200 p-3 text-[13px] sm:col-span-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-slate-600">
          <LockKeyhole className="size-4 shrink-0" /> Weights are locked. They come from the weighbridge.
        </span>
        {!show && (
          <button type="button" className="btn-secondary py-1" onClick={() => setShow(true)}>
            Manual entry (admin password)
          </button>
        )}
      </div>
      {show && (
        <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
          <input type="email" autoComplete="off" className="input" placeholder="Administrator email" aria-label="Administrator email" value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={onKey} />
          <input type="password" autoComplete="off" className="input" placeholder="Password" aria-label="Administrator password" value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={onKey} />
          <button type="button" className="btn-primary" disabled={pending} onClick={submit}>
            {pending ? "Checking…" : "Unlock"}
          </button>
          {error && <p role="alert" className="text-red-700 sm:col-span-3">{error}</p>}
        </div>
      )}
    </div>
  );
}
