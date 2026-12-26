/**
 * Bulk upload of masters (parties, brokers, varieties, locations).
 * Rows are pasted from Excel (tab-separated) or read from a CSV file. A first row whose
 * first cell is "name" is a header and columns are matched by name; otherwise columns are
 * taken in the order shown in BULK_SPECS. Pure functions: used by the form (preview) and
 * the server action (save).
 */

export type BulkKind = "parties" | "brokers" | "varieties" | "locations";

type Col = { key: string; label: string; aliases: string[]; required?: boolean; hint?: string };

export const BULK_SPECS: Record<BulkKind, { title: string; cols: Col[]; example: string[][] }> = {
  parties: {
    title: "Parties",
    cols: [
      { key: "name", label: "Name", aliases: ["name", "party", "party name", "naam"], required: true },
      { key: "phone", label: "Phone (optional)", aliases: ["phone", "mobile", "number", "phone number", "mobile number", "contact"] },
      { key: "kind", label: "Type (optional)", aliases: ["kind", "type"], hint: "supplier / customer / both — default supplier" },
      { key: "gstin", label: "GSTIN (optional)", aliases: ["gstin", "gst", "gst no", "gst number"] },
    ],
    example: [
      ["Ram Kisan", "9876543210", "supplier", ""],
      ["Shyam Traders", "", "both", "09ABCDE1234F1Z5"],
    ],
  },
  brokers: {
    title: "Brokers",
    cols: [
      { key: "name", label: "Name", aliases: ["name", "broker", "broker name", "naam"], required: true },
      { key: "phone", label: "Phone (optional)", aliases: ["phone", "mobile", "number", "phone number", "mobile number", "contact"] },
      { key: "commission", label: "Brokerage ₹/q (optional)", aliases: ["commission", "brokerage", "rate", "commission per qtl", "brokerage per qtl"] },
    ],
    example: [
      ["Ramesh Dalal", "9876500000", "8"],
      ["Suresh", "9876511111", ""],
    ],
  },
  varieties: {
    title: "Varieties",
    cols: [
      { key: "name", label: "Name", aliases: ["name", "variety", "variety name", "naam"], required: true },
      { key: "code", label: "Code (optional)", aliases: ["code", "short code"] },
      { key: "bag", label: "Bag weight kg (optional)", aliases: ["bag", "bag weight", "bag weight kg", "bag kg"], hint: "default 50" },
      { key: "yield", label: "Yield % (optional)", aliases: ["yield", "yield %", "yield pct", "est yield"], hint: "default 65" },
      { key: "category", label: "Paddy / rice (optional)", aliases: ["category", "paddy/rice", "paddyrice", "kind"], hint: "paddy or rice" },
      { key: "type", label: "Type of rice (optional)", aliases: ["type", "type of rice", "rice type"] },
      { key: "length", label: "Length (optional)", aliases: ["length", "rice length"] },
    ],
    example: [
      ["Hybrid 6.7 MM", "H67", "50", "62", "rice", "Hybrid", "6.70"],
      ["Sharbati Paddy", "", "", "", "paddy", "", ""],
    ],
  },
  locations: {
    title: "Locations",
    cols: [
      { key: "name", label: "Name", aliases: ["name", "location", "godown", "location name", "naam"], required: true },
      { key: "code", label: "Code (optional)", aliases: ["code", "short code"] },
      { key: "kind", label: "Type (optional)", aliases: ["kind", "type"], hint: "yard / raw_store / processing / finished_store / other — default raw_store" },
    ],
    example: [
      ["Godown 3", "G3", "raw_store"],
      ["Front yard", "", "yard"],
    ],
  },
};

/** "Rice" / "chawal" / "paddy" / "dhan" as typed in Excel. */
export function varietyCategory(v?: string): "paddy" | "rice" | null {
  const k = (v ?? "").trim().toLowerCase();
  return /^(rice|chawal|चावल)$/.test(k) ? "rice" : /^(paddy|dhan|dhaan|धान)$/.test(k) ? "paddy" : null;
}

const PARTY_KINDS = ["supplier", "customer", "both"];
const LOCATION_KINDS = ["yard", "raw_store", "processing", "finished_store", "other"];

export type BulkRow = { line: number; values: Record<string, string>; error?: string };

/** Split one CSV line, honouring quotes. */
function csvCells(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out;
}

export const cleanName = (s: string) => s.replace(/\s+/g, " ").trim();
export const nameKey = (s: string) => cleanName(s).toLowerCase();

/** Parse pasted / CSV text into rows, with a per-row error when a row cannot be saved. */
export function parseBulk(kind: BulkKind, text: string): BulkRow[] {
  const spec = BULK_SPECS[kind];
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const rows: { line: number; cells: string[] }[] = [];
  lines.forEach((l, i) => {
    if (!l.trim()) return;
    const cells = (l.includes("\t") ? l.split("\t") : csvCells(l)).map((c) => c.trim());
    if (cells.every((c) => !c)) return;
    rows.push({ line: i + 1, cells });
  });
  if (!rows.length) return [];

  // Header row: map columns by name.
  let order = spec.cols.map((c) => c.key);
  const first = rows[0]!.cells.map((c) => c.toLowerCase().replace(/[^a-z0-9%₹ ]/g, "").trim());
  const looksHeader = first.some((h) => spec.cols.find((c) => c.key === "name")!.aliases.includes(h));
  if (looksHeader) {
    order = first.map((h) => spec.cols.find((c) => c.aliases.includes(h) || c.key === h)?.key ?? "");
    rows.shift();
  }

  const seen = new Set<string>();
  return rows.map(({ line, cells }) => {
    const values: Record<string, string> = {};
    order.forEach((k, i) => {
      if (k && cells[i] !== undefined && values[k] === undefined) values[k] = cells[i]!;
    });
    values.name = cleanName(values.name ?? "");
    const row: BulkRow = { line, values };
    const err = rowError(kind, values);
    if (err) row.error = err;
    else if (seen.has(nameKey(values.name))) row.error = "Same name appears twice in this list";
    seen.add(nameKey(values.name));
    return row;
  });
}

function rowError(kind: BulkKind, v: Record<string, string>): string | undefined {
  if (!v.name) return "Name is missing";
  if (v.name.length > 120) return "Name is too long";
  if (v.phone) {
    const digits = v.phone.replace(/[^\d]/g, "");
    if (digits.length < 10 || digits.length > 13) return "Phone should have 10 digits";
  }
  if (kind === "parties" && v.kind && !PARTY_KINDS.includes(v.kind.toLowerCase())) return "Type must be supplier, customer or both";
  if (kind === "locations" && v.kind && !LOCATION_KINDS.includes(v.kind.toLowerCase().replace(/\s+/g, "_"))) {
    return "Type must be yard, raw_store, processing, finished_store or other";
  }
  for (const k of ["commission", "bag", "yield"]) {
    if (v[k] && Number.isNaN(Number(v[k]))) return `${k === "commission" ? "Brokerage" : k === "bag" ? "Bag weight" : "Yield"} must be a number`;
  }
  if (v.bag && Number(v.bag) <= 0) return "Bag weight must be more than 0";
  if (v.yield && (Number(v.yield) < 0 || Number(v.yield) > 100)) return "Yield must be between 0 and 100";
  return undefined;
}

/** A phone kept as typed but tidied: digits, an optional leading +. */
export function cleanPhone(s: string | undefined) {
  if (!s) return null;
  const t = s.trim();
  return (t.startsWith("+") ? "+" : "") + t.replace(/[^\d]/g, "");
}

export function codeFrom(name: string, sep: string) {
  return name.replace(/\s+/g, sep).replace(/[^A-Za-z0-9-]/g, "").toUpperCase().slice(0, 20) || "X";
}

export function partyKind(v: string | undefined) {
  return v ? v.toLowerCase() : "supplier";
}

export function locationKind(v: string | undefined) {
  return v ? v.toLowerCase().replace(/\s+/g, "_") : "raw_store";
}

/** CSV text of the template (header + examples) for a master. */
export function templateCsv(kind: BulkKind) {
  const spec = BULK_SPECS[kind];
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return [spec.cols.map((c) => c.key), ...spec.example].map((r) => r.map(esc).join(",")).join("\n") + "\n";
}
