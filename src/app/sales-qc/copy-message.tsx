"use client";

import { useState } from "react";

/** Copy the loading details so they can be pasted into the mill group. */
export function CopyMessage({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 2000);
        } catch {
          setDone(false);
        }
      }}
      className="min-h-12 rounded-xl border-2 border-[#d7dde8] bg-white text-[15px] font-bold text-[#13284b]"
    >
      {done ? "Copied" : "Copy details"}
    </button>
  );
}
