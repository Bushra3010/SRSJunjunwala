"use client";

import { useEffect } from "react";

/** Opens the print dialog once the slip is on screen ("Save + Ticket"). */
export function AutoPrint() {
  useEffect(() => {
    const t = setTimeout(() => window.print(), 400);
    return () => clearTimeout(t);
  }, []);
  return null;
}
