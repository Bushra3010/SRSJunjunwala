"use client";

import { useActionState, useState } from "react";
import { Copy, KeyRound } from "lucide-react";
import { createDevice } from "./actions";

/** Create a machine API key. The key is shown only here, once. */
export function NewDevice() {
  const [state, action, pending] = useActionState(createDevice, null);
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-3">
      <form action={action} className="flex flex-wrap items-end gap-2">
        <label className="label">
          Machine name
          <input name="name" required className="input mt-1 w-56" placeholder="e.g. Kanta 1 (main gate)" />
        </label>
        <button className="btn-primary" disabled={pending}>
          <KeyRound className="size-4" /> {pending ? "Creating…" : "Create API key"}
        </button>
      </form>
      {state?.error && <p className="text-[13px] font-semibold text-danger">{state.error}</p>}
      {state?.key && (
        <div className="rounded-lg border-2 border-[#c08a24] bg-[#fbf3e2] p-3">
          <p className="text-[13px] font-bold text-[#7a5408]">API key for {state.name} — copy it now. It will not be shown again.</p>
          <div className="mt-2 flex gap-2">
            <code className="min-w-0 flex-1 overflow-x-auto rounded bg-white px-2 py-1.5 font-mono text-[13px] break-all">{state.key}</code>
            <button
              type="button"
              className="btn-secondary shrink-0"
              onClick={() => {
                navigator.clipboard?.writeText(state.key!);
                setCopied(true);
              }}
            >
              <Copy className="size-4" /> {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <p className="mt-2 text-[12px] text-[#7a5408]">Give it to the weighbridge software vendor with the API document. Anyone with this key can create tickets.</p>
        </div>
      )}
    </div>
  );
}
