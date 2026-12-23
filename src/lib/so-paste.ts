/**
 * Reading a pasted sauda / sales order message into the sales order form.
 *
 * The text comes from WhatsApp or a sauda note, so labels vary ("F.O.R Karnal", "Rate - 4621",
 * "CD 2% 1 day", "420 qtl"). Nothing here saves anything: the result only fills the form, the
 * person checks it and presses Create. What was read and what was not is listed back to them.
 */

export type PasteOption = { id: string; name: string };

export type SoPrefill = {
  party_id?: string;
  new_party_name?: string;
  broker_id?: string;
  order_date?: string;
  due?: string;
  notes?: string;
  for_place?: string;
  billing_name?: string;
  packing_kg?: number;
  cd_pct?: number;
  cd_days?: number;
  brokerage_pct?: number;
  moisture_max_pct?: number;
  daane_g?: number;
  kett?: number;
  grain_length_mm?: number;
  loading_from?: string;
  lines?: { variety_id: string; ordered_kg: number; rate_per_qtl: number | null }[];
};

export type SoParse = {
  prefill: SoPrefill;
  /** What was read, in the words of the form. */
  understood: { label: string; value: string }[];
  /** Pieces of the text that could not be placed; they are kept in the notes. */
  unknown: string[];
};

type Key =
  | "brokerage" | "broker" | "billing" | "party" | "for" | "due" | "loading" | "date" | "packing" | "cd"
  | "moisture" | "daane" | "kett" | "length" | "variety" | "qty" | "rate" | "notes";

/** `anywhere` labels are found inside a line; the others only at its start (they are ordinary words too). */
const RULES: { key: Key; alts: string; anywhere: boolean }[] = [
  { key: "brokerage", alts: "brokerage|dalali", anywhere: true },
  { key: "broker", alts: "broker name|broker|dalal", anywhere: true },
  { key: "broker", alts: "through|thru|agent", anywhere: false },
  { key: "billing", alts: "billing name|billing|bill to|bill name|invoice name|invoice to", anywhere: true },
  { key: "party", alts: "party name|party|customer name|customer|buyer name|buyer|purchaser|m\\/s", anywhere: true },
  { key: "due", alts: "required by|delivery by|delivery upto|delivery up to|delivery till|complete by|upto|up to", anywhere: true },
  { key: "due", alts: "till", anywhere: false },
  { key: "for", alts: "f\\.?\\s?o\\.?\\s?r\\.?|delivery place|delivery at|destination", anywhere: true },
  { key: "for", alts: "for|delivery|station", anywhere: false },
  { key: "loading", alts: "loading from|loading start|loading date|loading|lifting from|lifting", anywhere: true },
  { key: "date", alts: "order date|sauda date|dated", anywhere: true },
  { key: "date", alts: "date|dt", anywhere: false },
  { key: "packing", alts: "packing|bharti|bag size", anywhere: true },
  { key: "cd", alts: "cash discount|c\\.d\\.?|cd", anywhere: true },
  { key: "moisture", alts: "moisture|moist|nami", anywhere: true },
  { key: "daane", alts: "daane|daana|dane|dana", anywhere: true },
  { key: "kett", alts: "kett|ket", anywhere: true },
  { key: "length", alts: "grain length|length", anywhere: true },
  { key: "variety", alts: "variety|quality|commodity|product", anywhere: true },
  { key: "variety", alts: "item|maal", anywhere: false },
  { key: "qty", alts: "quantity|qty|total weight|weight", anywhere: true },
  { key: "rate", alts: "rate|bhav|bhaav|price", anywhere: true },
  { key: "notes", alts: "remarks|remark|notes|note|terms", anywhere: false },
];

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const GENERIC = new Set(["hybrid", "paddy", "rice", "mm", "sella", "steam", "raw", "new", "old"]);

const norm = (s: string) => s.toLowerCase().replace(/m\/s\.?/g, "").replace(/[^a-z0-9]/g, "");
const cleanValue = (s: string) => s.replace(/^[\s:=\-–—.>*]+/, "").replace(/[\s,;:\-–—*]+$/, "").trim();
const firstNumber = (s: string): number | null => {
  const m = s.replace(/(\d),(?=\d{2,3}(\D|$))/g, "$1").match(/\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
};
const pad = (n: number) => String(n).padStart(2, "0");

/** "18/12/2026", "18-12-26", "18.12", "18 Dec", "18th December 2026" → "2026-12-18". Without a year, the next such date. */
export function parseDate(s: string, today = new Date()): string | null {
  let d = 0, m = 0, y = 0;
  const iso = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  const numeric = s.match(/(\d{1,2})\s*[\/.\-]\s*(\d{1,2})(?:\s*[\/.\-]\s*(\d{2,4}))?/);
  const worded = s.match(/(\d{1,2})(?:st|nd|rd|th)?[\s\-.]*([a-z]{3,9})\.?[\s\-.,]*(\d{2,4})?/i);
  if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else if (worded && MONTHS[worded[2].slice(0, 3).toLowerCase()]) [d, m, y] = [Number(worded[1]), MONTHS[worded[2].slice(0, 3).toLowerCase()], Number(worded[3] ?? 0)];
  else if (numeric) [d, m, y] = [Number(numeric[1]), Number(numeric[2]), Number(numeric[3] ?? 0)];
  else return null;
  if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12)) return null;
  if (y && y < 100) y += 2000;
  if (!y) {
    y = today.getFullYear();
    // A date with no year that is long past means next year ("31 Jan" written in December).
    if (new Date(y, m - 1, d).getTime() < today.getTime() - 60 * 86400000) y += 1;
  }
  return `${y}-${pad(m)}-${pad(d)}`;
}

function matchName(value: string, list: PasteOption[]): PasteOption | null {
  const v = norm(value);
  if (v.length < 3) return null;
  return list.find((o) => norm(o.name) === v) ?? list.find((o) => { const n = norm(o.name); return n.length >= 4 && (v.includes(n) || (v.length >= 5 && n.includes(v))); }) ?? null;
}

function matchVariety(text: string, varieties: PasteOption[]): PasteOption | null {
  const t = norm(text.replace(/\./g, "p"));
  const whole = varieties.filter((v) => t.includes(norm(v.name.replace(/\./g, "p")))).sort((a, b) => b.name.length - a.name.length)[0];
  if (whole) return whole;
  // By the size in the name: "6.80 mm" is "Hybrid 6.8 MM".
  const sizes = [...text.matchAll(/(?<![\d.])(\d{1,2}\.\d{1,2})(?![\d.])/g)].map((m) => Number(m[1]));
  for (const v of varieties) {
    const n = v.name.match(/\d{1,2}\.\d{1,2}/);
    if (n && sizes.includes(Number(n[0]))) return v;
  }
  // By a word only that variety has ("Dubaar", "Sambha").
  const words = new Set(text.toLowerCase().split(/[^a-z]+/).filter(Boolean));
  return varieties.find((v) => v.name.toLowerCase().split(/[^a-z]+/).some((w) => w.length >= 4 && !GENERIC.has(w) && words.has(w))) ?? null;
}

/** Quintals from "420 qtl", "42 MT", "42000 kg", "840 bags" (bags need the packing). */
function readQty(text: string, assumeQuintal: boolean): { q?: number; bags?: number; packing?: number } | null {
  const t = text.replace(/(\d),(?=\d{2,3}(\D|$))/g, "$1");
  const m = t.match(/(\d+(?:\.\d+)?)\s*(quintals?|qtls?\.?|qntls?|kuntal|kwintal|q|m\.?\s?t\.?|tonnes?|tons?|kgs?|kg\.|bags?|katta|katte|bori|bora)(?![a-z])/i);
  if (m) {
    const n = Number(m[1]);
    const u = m[2].toLowerCase().replace(/[.\s]/g, "");
    if (/^(mt|ton|tons|tonne|tonnes)$/.test(u)) return { q: n * 10 };
    if (/^kg/.test(u)) return n <= 100 ? { packing: n } : { q: n / 100 };
    if (/^(bag|bags|katta|katte|bori|bora)$/.test(u)) return { bags: n };
    return { q: n };
  }
  if (assumeQuintal) {
    const n = firstNumber(t);
    if (n != null) return { q: n };
  }
  return null;
}

function readRate(text: string): number | null {
  const t = text.replace(/(\d),(?=\d{2,3}(\D|$))/g, "$1");
  const m = t.match(/(?:@|₹|rs\.?|inr)\s*(\d+(?:\.\d+)?)/i) ?? t.match(/(\d+(?:\.\d+)?)\s*(?:\/-|\/\s*q|per\s*q|per\s*quintal|\/\s*qtl|per\s*qtl)/i);
  return m ? Number(m[1]) : null;
}

type Hit = { key: Key; start: number; end: number };

function findLabels(seg: string): Hit[] {
  const hits: Hit[] = [];
  for (const r of RULES) {
    const re = new RegExp(`${r.anywhere ? "(?<![a-z])" : "^"}(?:${r.alts})(?![a-z])`, "gi");
    for (const m of seg.matchAll(re)) hits.push({ key: r.key, start: m.index, end: m.index + m[0].length });
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: Hit[] = [];
  for (const h of hits) if (!kept.length || h.start >= kept[kept.length - 1].end) kept.push(h);
  return kept;
}

export function parseSoText(
  text: string,
  lists: { parties: PasteOption[]; brokers: PasteOption[]; varieties: PasteOption[] },
  today = new Date(),
): SoParse {
  const p: SoPrefill = {};
  const understood: { label: string; value: string }[] = [];
  const unknown: string[] = [];
  const said = (label: string, value: string) => understood.push({ label, value });

  type Draft = { variety?: PasteOption; q?: number; bags?: number; rate?: number };
  const drafts: Draft[] = [];
  const cur = () => drafts[drafts.length - 1] ?? (drafts.push({}), drafts[drafts.length - 1]);
  const setVariety = (v: PasteOption) => {
    const c = cur();
    if (c.variety && c.variety.id !== v.id) drafts.push({ variety: v });
    else c.variety = v;
  };
  /** Looks for an item in free text: variety, quantity, rate, length. True when something was found. */
  const readItem = (s: string, assumeQuintal = false): boolean => {
    let found = false;
    const v = matchVariety(s, lists.varieties);
    if (v) { setVariety(v); found = true; }
    const mm = s.match(/(\d{1,2}\.\d{1,2})\s*mm/i);
    if (mm && p.grain_length_mm == null) { p.grain_length_mm = Number(mm[1]); found = true; }
    const rate = readRate(s);
    let rest = rate == null ? s : s.replace(/(?:@|₹|rs\.?|inr)\s*[\d,.]+/i, " ");
    if (mm) rest = rest.replace(mm[0], " ");
    // "50kg" next to a bag count is the packing, not the quantity.
    const pk = rest.match(/(\d+(?:\.\d+)?)\s*kgs?(?![a-z])/i);
    if (pk && Number(pk[1]) <= 100) {
      if (p.packing_kg == null) p.packing_kg = Number(pk[1]);
      rest = rest.replace(pk[0], " ");
      found = true;
    }
    const q = readQty(rest, assumeQuintal && rate == null);
    if (q?.packing != null && p.packing_kg == null) { p.packing_kg = q.packing; found = true; }
    if (q?.q != null && cur().q == null && cur().bags == null) { cur().q = q.q; found = true; }
    if (q?.bags != null && cur().q == null && cur().bags == null) { cur().bags = q.bags; found = true; }
    if (rate != null && cur().rate == null) { cur().rate = rate; found = true; }
    return found;
  };

  const segments = text
    .split(/\r?\n/)
    .flatMap((l) => l.split(/\s*[;|]\s*|,\s+|,(?=\D)/))
    .map((s) => s.replace(/[*_~`]/g, "").replace(/^\s*(?:[-•>]+\s*|\d{1,2}[.)]\s+)/, "").trim())
    .filter((s) => s && !/^(sauda|sales order|order|confirmation|sauda confirmation|sales order confirmation|so)\s*(confirmation|confirmed|details|note)?\s*:?$/i.test(s));

  for (const seg of segments) {
    const hits = findLabels(seg);
    const lead = cleanValue(hits.length ? seg.slice(0, hits[0].start) : seg);
    if (lead) {
      const item = readItem(lead);
      const party = p.party_id == null && p.new_party_name == null ? matchName(lead, lists.parties) : null;
      const broker = !party && p.broker_id == null ? matchName(lead, lists.brokers) : null;
      if (party) p.party_id = party.id;
      else if (broker) p.broker_id = broker.id;
      else if (!item) unknown.push(lead);
    }
    hits.forEach((h, i) => {
      const value = cleanValue(seg.slice(h.end, hits[i + 1]?.start ?? seg.length));
      const n = firstNumber(value);
      switch (h.key) {
        case "party": {
          if (!value) break;
          const m = matchName(value, lists.parties);
          if (m) { p.party_id = m.id; delete p.new_party_name; } else { delete p.party_id; p.new_party_name = value; }
          break;
        }
        case "broker": {
          const m = value ? matchName(value, lists.brokers) : null;
          if (m) p.broker_id = m.id;
          else if (value) unknown.push(`Broker "${value}" is not in the broker list`);
          break;
        }
        case "billing": if (value) p.billing_name = value; break;
        case "for": if (value) p.for_place = value; break;
        case "due": { const d = parseDate(value, today); if (d) p.due = d; else if (value) unknown.push(seg); break; }
        case "loading": { const d = parseDate(value, today); if (d) p.loading_from = d; else if (value) unknown.push(seg); break; }
        case "date": { const d = parseDate(value, today); if (d) p.order_date = d; else if (value) unknown.push(seg); break; }
        case "packing": if (n != null) p.packing_kg = n; break;
        case "brokerage": if (n != null) p.brokerage_pct = n; break;
        case "moisture": if (n != null) p.moisture_max_pct = n; break;
        case "daane": if (n != null) p.daane_g = n; break;
        case "kett": if (n != null) p.kett = n; break;
        case "cd": {
          if (n != null) p.cd_pct = n;
          const days = value.match(/(\d+)\s*(?:st|nd|rd|th)?\s*(?:days?|din)/i) ?? value.match(/(?:days?|din)\s*(\d+)/i);
          if (days) p.cd_days = Number(days[1]);
          break;
        }
        case "length": {
          if (n != null) p.grain_length_mm = n;
          if (n != null && !cur().variety) { const v = matchVariety(n.toFixed(2), lists.varieties); if (v) setVariety(v); }
          break;
        }
        case "variety": {
          const v = matchVariety(value, lists.varieties);
          if (v) setVariety(v);
          else if (value) unknown.push(`Variety "${value}" is not in the variety list`);
          readItem(value);
          break;
        }
        case "qty": { const q = readQty(value, true); if (q?.q != null) cur().q = q.q; else if (q?.bags != null) cur().bags = q.bags; break; }
        case "rate": if (n != null) cur().rate = n; break;
        case "notes": if (value) p.notes = p.notes ? `${p.notes}; ${value}` : value; break;
      }
    });
  }

  // The customer is often written only as the billing name.
  if (p.party_id == null && p.new_party_name == null && p.billing_name) {
    const m = matchName(p.billing_name, lists.parties);
    if (m) p.party_id = m.id;
    else p.new_party_name = p.billing_name;
  }

  const lines = drafts
    .map((d) => ({ ...d, q: d.q ?? (d.bags != null && p.packing_kg ? (d.bags * p.packing_kg) / 100 : undefined) }))
    .filter((d) => d.variety || d.q != null || d.rate != null);
  if (lines.length) p.lines = lines.map((d) => ({ variety_id: d.variety?.id ?? "", ordered_kg: Math.round((d.q ?? 0) * 10000) / 100, rate_per_qtl: d.rate ?? null }));
  for (const d of drafts) if (d.bags != null && d.q == null && !p.packing_kg) unknown.push(`${d.bags} bags: the packing (kg per bag) is needed to work out the weight`);

  const name = (list: PasteOption[], id?: string) => list.find((o) => o.id === id)?.name ?? "";
  if (p.party_id) said("Customer", name(lists.parties, p.party_id));
  else if (p.new_party_name) said("Customer", `${p.new_party_name} (new, will be added to the party list)`);
  if (p.broker_id) said("Broker", name(lists.brokers, p.broker_id));
  if (p.order_date) said("Order date", p.order_date);
  if (p.due) said("Required by", p.due);
  lines.forEach((d, i) =>
    said(lines.length > 1 ? `Line ${i + 1}` : "Order line", [d.variety?.name ?? "variety not found", d.q != null ? `${d.q} q` : "no quantity", d.rate != null ? `₹${d.rate} / q` : "no rate"].join(" · ")));
  if (p.for_place) said("F.O.R", p.for_place);
  if (p.billing_name) said("Billing name", p.billing_name);
  if (p.packing_kg != null) said("Packing", `${p.packing_kg} kg`);
  if (p.loading_from) said("Loading from", p.loading_from);
  if (p.cd_pct != null) said("CD", `${p.cd_pct}%${p.cd_days != null ? ` on day ${p.cd_days}` : ""}`);
  if (p.brokerage_pct != null) said("Brokerage", `${p.brokerage_pct}%`);
  if (p.moisture_max_pct != null) said("Moisture under", `${p.moisture_max_pct}%`);
  if (p.daane_g != null) said("Daane", `${p.daane_g} g`);
  if (p.kett != null) said("Kett", String(p.kett));
  if (p.grain_length_mm != null) said("Length", `${p.grain_length_mm} mm`);

  if (unknown.length) p.notes = [p.notes, ...unknown.filter((u) => !/is not in the|is needed to/.test(u))].filter(Boolean).join("; ") || undefined;
  return { prefill: p, understood, unknown };
}
