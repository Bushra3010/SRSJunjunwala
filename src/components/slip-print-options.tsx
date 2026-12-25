"use client";

import { useEffect, useState } from "react";
import { PrintButton } from "@/components/print-button";

const KEY = "slip-include-qc";

/**
 * Print button for a paddy slip (purchase slip or weighment slip), with a tick box that adds
 * the QC receiving line (party, broker, moisture, bags, claim) under the slip. The choice is remembered on this device.
 */
export function SlipPrintOptions({ className, label, againLabel }: { className?: string; label?: string; againLabel?: string } = {}) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    setOn(localStorage.getItem(KEY) === "1");
  }, []);
  useEffect(() => {
    const root = document.documentElement;
    if (on) root.dataset.slipQc = "1";
    else delete root.dataset.slipQc;
    return () => {
      delete root.dataset.slipQc;
    };
  }, [on]);
  return (
    <>
      <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-line bg-white px-3 py-2 text-[13px] font-medium">
        <input
          type="checkbox"
          className="size-4"
          checked={on}
          onChange={(e) => {
            setOn(e.target.checked);
            localStorage.setItem(KEY, e.target.checked ? "1" : "0");
          }}
        />
        Include QC data
      </label>
      <PrintButton className={className} label={label} againLabel={againLabel} />
    </>
  );
}
