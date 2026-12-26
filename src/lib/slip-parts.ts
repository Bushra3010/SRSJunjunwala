/** What a weighment slip can print. Kept in weighment_slip_format; a part not saved there uses `on`. */
export const SLIP_PARTS = [
  { key: "title", label: "Heading “Weighment Slip”", on: true },
  { key: "rst", label: "RST number", on: true },
  { key: "vehicle_no", label: "Vehicle number", on: true },
  { key: "party", label: "Party name", on: true },
  { key: "broker", label: "Broker", on: false },
  { key: "order_no", label: "PO / SO number", on: false },
  { key: "variety", label: "Variety (from the PO / SO)", on: false },
  { key: "charges", label: "Weighing charges", on: true },
  { key: "date", label: "Date", on: true },
  { key: "vehicle_type", label: "Vehicle type", on: true },
  { key: "material", label: "Material", on: true },
  { key: "gross", label: "Gross weight", on: true },
  { key: "tare", label: "Tare weight", on: true },
  { key: "net", label: "Net weight", on: true },
  { key: "weigh_times", label: "Date and time of each weight", on: true },
  { key: "net_words", label: "Net weight in words", on: true },
  { key: "qc", label: "QC line (moisture, bags, claim), always", on: false },
  { key: "signatures", label: "Driver and operator signature", on: true },
] as const;

export type SlipPart = (typeof SLIP_PARTS)[number]["key"];
export type SlipParts = Record<SlipPart, boolean>;

export function slipParts(saved: unknown): SlipParts {
  const s = (saved ?? {}) as Record<string, unknown>;
  return Object.fromEntries(SLIP_PARTS.map((p) => [p.key, typeof s[p.key] === "boolean" ? s[p.key] : p.on])) as SlipParts;
}
