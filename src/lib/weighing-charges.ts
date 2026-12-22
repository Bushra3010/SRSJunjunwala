/**
 * Weighing charges taken from the driver, by vehicle (client's rate list, 23 Dec 2026).
 * The operator picks the vehicle; the charge follows and is printed on the weighment slip.
 */
export const VEHICLE_CHARGES: { type: string; charge: number }[] = [
  { type: "Pickup", charge: 50 },
  { type: "Trolley", charge: 100 },
  { type: "DCM", charge: 100 },
  { type: "6 Tyre", charge: 100 },
  { type: "10 Tyre", charge: 200 },
  { type: "12 Tyre", charge: 200 },
  { type: "14 Tyre", charge: 200 },
  { type: "16 Tyre", charge: 250 },
  { type: "18 Tyre", charge: 250 },
  { type: "22 Tyre", charge: 300 },
];

export function chargeFor(vehicleType: string | null | undefined): number | null {
  return VEHICLE_CHARGES.find((v) => v.type === vehicleType)?.charge ?? null;
}

/** Fired on the window once an administrator's password has unlocked manual entry on this page. */
export const MANUAL_UNLOCK_EVENT = "wb-manual-unlock";
