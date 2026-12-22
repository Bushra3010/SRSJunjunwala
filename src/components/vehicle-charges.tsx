"use client";

import { useEffect, useState } from "react";
import { MANUAL_UNLOCK_EVENT, VEHICLE_CHARGES, chargeFor } from "@/lib/weighing-charges";

/**
 * Vehicle type and the weighing charge that goes with it. The charge follows the vehicle
 * (10 Tyre -> Rs 200) and cannot be typed until manual entry is unlocked.
 */
export function VehicleCharges() {
  const [type, setType] = useState("");
  const [charge, setCharge] = useState("");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const on = () => setOpen(true);
    window.addEventListener(MANUAL_UNLOCK_EVENT, on);
    return () => window.removeEventListener(MANUAL_UNLOCK_EVENT, on);
  }, []);
  return (
    <>
      <div>
        <label className="label" htmlFor="vehicle_type">Vehicle type *</label>
        <select
          id="vehicle_type"
          name="vehicle_type"
          className="input"
          required
          value={type}
          onChange={(e) => {
            setType(e.target.value);
            const c = chargeFor(e.target.value);
            setCharge(c === null ? "" : String(c));
          }}
        >
          <option value="">Choose vehicle</option>
          {VEHICLE_CHARGES.map((v) => (
            <option key={v.type} value={v.type}>
              {v.type} — ₹{v.charge}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label className="label" htmlFor="charges">Weighing charges (₹){open ? "" : " · locked"}</label>
        <input
          id="charges"
          name="charges"
          type="number"
          min="0"
          step="1"
          inputMode="numeric"
          className={`input${open ? "" : " bg-slate-100"}`}
          readOnly={!open}
          title={open ? undefined : "Set by the vehicle type. Unlock manual entry to type another amount."}
          value={charge}
          onChange={(e) => setCharge(e.target.value)}
        />
        <p className="mt-1 text-xs text-slate-500">Taken from the driver and printed on the weighment slip.</p>
      </div>
    </>
  );
}
