"use client";

import { useEffect, useState } from "react";
import { Printer } from "lucide-react";

/** `againLabel` replaces the label once the print dialog has been opened on this page ("Print again"). */
export function PrintButton({ className = "btn-secondary", label = "Print", againLabel }: { className?: string; label?: string; againLabel?: string }) {
  const [printed, setPrinted] = useState(false);
  useEffect(() => {
    const on = () => setPrinted(true);
    window.addEventListener("afterprint", on);
    return () => window.removeEventListener("afterprint", on);
  }, []);
  return (
    <button type="button" className={className} onClick={() => window.print()}>
      <Printer className="size-4" /> {printed && againLabel ? againLabel : label}
    </button>
  );
}
