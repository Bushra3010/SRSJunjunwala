"use client";

import { useRef } from "react";
import { useFormStatus } from "react-dom";

function Box({ checked, label }: { checked: boolean; label: string }) {
  const { pending } = useFormStatus();
  return (
    <input
      type="checkbox"
      defaultChecked={checked}
      disabled={pending}
      aria-label={label}
      className="size-5 cursor-pointer accent-[#1f6b32] disabled:opacity-50"
      onChange={(e) => e.currentTarget.form?.requestSubmit()}
    />
  );
}

/** One of the three ticks on a trip; ticking saves straight away. */
export function Tick({
  id,
  pid,
  field,
  checked,
  label,
  here,
  action,
}: {
  id: string;
  pid: string;
  field: "unloaded" | "freight_paid" | "payment_received";
  checked: boolean;
  label: string;
  here: string;
  action: (fd: FormData) => Promise<void>;
}) {
  const ref = useRef<HTMLFormElement>(null);
  return (
    <form ref={ref} action={action} className="inline-flex">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="pid" value={pid} />
      <input type="hidden" name="field" value={field} />
      <input type="hidden" name="value" value={String(!checked)} />
      <input type="hidden" name="here" value={here} />
      <Box checked={checked} label={label} />
    </form>
  );
}
