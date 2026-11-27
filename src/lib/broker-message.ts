/**
 * Reading a broker's WhatsApp message into a draft purchase order.
 *
 * Brokers write in running Hinglish, not a form. Three real messages:
 *
 *   Dhan 2 trali 2200 piad sangram shing tr
 *   Dhan 2 trala 2210 piad 320 kuntal
 *   Dhan 500 kuntal 2200 piad
 *
 * The shape is always the same underneath: a commodity, an amount (either a
 * count of vehicles or an explicit weight in quintals), a rate marked by
 * "piad", and sometimes a party name left over at the end.
 *
 * Nothing here writes anything. A parse is a SUGGESTION — it produces a draft
 * for a person to approve, and says how confident it is and which words it did
 * not understand, so a half-understood message is obvious rather than silent.
 */

export type VehicleKind = "trali" | "trala" | "truck" | "pickup";

/** Average quintals per vehicle. The administrator sets these; these are the defaults. */
export type VehicleAverages = Record<VehicleKind, number>;

export const DEFAULT_VEHICLE_AVERAGES: VehicleAverages = {
  trali: 80,
  trala: 120,
  truck: 300,
  pickup: 50,
};

/** Spellings seen in broker messages, mapped to the vehicle they mean. */
const VEHICLE_WORDS: Record<string, VehicleKind> = {
  trali: "trali", traly: "trali", trolly: "trali", trolley: "trali", troli: "trali",
  trala: "trala", trailer: "trala", tralla: "trala", trale: "trala",
  truck: "truck", truk: "truck", lorry: "truck", gaadi: "truck", gadi: "truck",
  pickup: "pickup", pikup: "pickup", "pick-up": "pickup", chhota: "pickup",
};

/** Words meaning "quintal". */
const QUINTAL_WORDS = new Set(["kuntal", "quintal", "quintals", "qntl", "qtl", "qt", "kuintal", "kuntal", "q"]);

/** Words that mark the number before them as the rate per quintal. */
const RATE_WORDS = new Set(["piad", "paid", "pyad", "payd", "rate", "bhav", "bhaav", "rs", "rupees"]);

/** Commodity words. Only paddy for now; the mill buys nothing else by message. */
const COMMODITY_WORDS: Record<string, string> = {
  dhan: "paddy", dhaan: "paddy", paddy: "paddy", धान: "paddy",
};

/** Noise that carries no meaning for the order. */
const FILLER = new Set(["hai", "h", "ka", "ki", "ke", "se", "me", "mein", "aur", "and", "ok", "plz", "please", "ji"]);

export type ParsedVehicles = { kind: VehicleKind; count: number };

export type ParsedBrokerMessage = {
  commodity: string | null;
  vehicles: ParsedVehicles[];
  /** Total vehicles across all kinds, which is what the PO shows. */
  vehicleCount: number;
  /** Quintals: the explicit figure when the broker gave one, else vehicles x average. */
  quintals: number | null;
  /** True when the broker wrote the weight rather than it being inferred from vehicles. */
  quintalsExplicit: boolean;
  ratePerQuintal: number | null;
  /** Left-over words, taken as the party. Empty means the slip is deducted FIFO. */
  party: string | null;
  /** Words we could not place. Any entry here drops confidence to "low". */
  unparsed: string[];
  confidence: "high" | "medium" | "low";
};

const titleCase = (s: string) =>
  s.replace(/\S+/g, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase());

/**
 * Parse one broker message.
 *
 * Deliberately conservative: a number is only read as a rate, a weight or a
 * vehicle count when a word next to it says so. A number nobody claims is
 * reported in `unparsed` rather than guessed at.
 */
export function parseBrokerMessage(
  raw: string,
  averages: VehicleAverages = DEFAULT_VEHICLE_AVERAGES,
): ParsedBrokerMessage {
  const tokens = String(raw ?? "")
    .toLowerCase()
    .replace(/[,;|]/g, " ")
    .replace(/(\d)([a-z])/g, "$1 $2") // "2trali" -> "2 trali"
    .replace(/([a-z])(\d)/g, "$1 $2")
    .split(/\s+/)
    .filter(Boolean);

  const used = new Array(tokens.length).fill(false);
  const num = (i: number) => {
    if (i < 0 || i >= tokens.length) return null;
    const n = Number(tokens[i].replace(/[^\d.]/g, ""));
    return /^\d/.test(tokens[i]) && Number.isFinite(n) ? n : null;
  };
  const take = (...ix: number[]) => ix.forEach((i) => { if (i >= 0 && i < tokens.length) used[i] = true; });

  let commodity: string | null = null;
  const vehicles: ParsedVehicles[] = [];
  let quintals: number | null = null;
  let quintalsExplicit = false;
  let rate: number | null = null;

  tokens.forEach((t, i) => {
    // Commodity.
    if (COMMODITY_WORDS[t]) {
      commodity = COMMODITY_WORDS[t];
      take(i);
      return;
    }
    // "<n> trali" — a count of vehicles. A bare vehicle word means one.
    const kind = VEHICLE_WORDS[t];
    if (kind) {
      const before = num(i - 1);
      const count = before ?? 1;
      vehicles.push({ kind, count });
      take(i, before == null ? -1 : i - 1);
      return;
    }
    // "<n> kuntal" — the weight, as written by the broker.
    if (QUINTAL_WORDS.has(t)) {
      const before = num(i - 1);
      if (before != null) {
        quintals = (quintals ?? 0) + before;
        quintalsExplicit = true;
        take(i, i - 1);
      } else {
        take(i);
      }
      return;
    }
    // "<n> piad" — the rate. Also "piad <n>", which some brokers write.
    if (RATE_WORDS.has(t)) {
      const before = num(i - 1);
      const after = num(i + 1);
      if (before != null) {
        rate = before;
        take(i, i - 1);
      } else if (after != null) {
        rate = after;
        take(i, i + 1);
      } else {
        take(i);
      }
      return;
    }
    if (FILLER.has(t)) take(i);
  });

  // Weight from the vehicles when the broker did not write one.
  const vehicleCount = vehicles.reduce((s, v) => s + v.count, 0);
  if (!quintalsExplicit && vehicles.length > 0) {
    quintals = vehicles.reduce((s, v) => s + v.count * (averages[v.kind] ?? 0), 0);
  }

  // Whatever is left and looks like words is the party; leftover numbers are not.
  const leftover = tokens.filter((t, i) => !used[i]);
  const words = leftover.filter((t) => /^[a-z]/i.test(t));
  const strayNumbers = leftover.filter((t) => /^\d/.test(t));
  const party = words.length ? titleCase(words.join(" ")) : null;

  const confidence: ParsedBrokerMessage["confidence"] =
    strayNumbers.length > 0 || quintals == null || rate == null
      ? "low"
      : commodity && (quintalsExplicit || vehicles.length > 0)
        ? "high"
        : "medium";

  return {
    commodity,
    vehicles,
    vehicleCount,
    quintals: quintals == null ? null : Math.round(quintals * 100) / 100,
    quintalsExplicit,
    ratePerQuintal: rate,
    party,
    unparsed: strayNumbers,
    confidence,
  };
}

/** One line a person can read on the approval screen before accepting the draft. */
export function describeParse(p: ParsedBrokerMessage, averages: VehicleAverages = DEFAULT_VEHICLE_AVERAGES): string {
  const bits: string[] = [];
  if (p.vehicles.length) {
    bits.push(p.vehicles.map((v) => `${v.count} ${v.kind}${v.count > 1 ? "s" : ""}`).join(" + "));
  }
  if (p.quintals != null) {
    bits.push(
      p.quintalsExplicit
        ? `${p.quintals} q (as written)`
        : `${p.quintals} q (${p.vehicles.map((v) => `${v.count}x${averages[v.kind]}`).join(" + ")})`,
    );
  }
  if (p.ratePerQuintal != null) bits.push(`₹${p.ratePerQuintal}/q`);
  bits.push(p.party ? `party ${p.party}` : "no party — deduct FIFO");
  return bits.join(" · ");
}
