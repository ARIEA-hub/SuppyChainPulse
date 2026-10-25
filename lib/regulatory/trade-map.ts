/**
 * Deriving affected trades from a CFR citation, so that some rules can promote themselves.
 *
 * The earlier position was that promotion cannot be automated because a rule "states an agency and
 * a CFR part, not `hvac`". That was half right. It is true of the *prose* — matching regulatory
 * English against the trade vocabulary found one hit in thirty-one rules and the hit was a
 * hospital's name. It is not true of the *citation*: 40 CFR 745 is lead-based paint and always
 * will be, and the trades that touches do not depend on judgement.
 *
 * So the mapping is a table of CFR parts whose subject matter is fixed, each with the trades it
 * implies and why. A citation in the table at `certain` confidence promotes without a human; a
 * citation at `likely`, or one not in the table at all, still queues.
 *
 * **What keeps this safe is how little it claims.** The table covers parts whose subject is narrow
 * and stable. 40 CFR as a whole is not in it — EPA regulates everything from pesticides to
 * refrigerants — only the parts that are about one thing. Adding a broad entry to raise coverage
 * would trade the one property that makes automation defensible for a larger number.
 *
 * Changing this table changes which rules reach suppliers unattended, so `TRADE_MAP_VERSION` is
 * recorded on every policy promoted through it. A policy promoted by v1 stays attributable to v1.
 */
import type { TradeSlug } from "@/lib/pipeline/normalizer";

export const TRADE_MAP_VERSION = "cfr-trade-map/v1";

export type MapConfidence = "certain" | "likely";

interface TradeMapping {
  title: number;
  /** Inclusive part range. A single part is written as the same number twice. */
  parts: [number, number];
  trades: readonly TradeSlug[];
  confidence: MapConfidence;
  /** What the part is about, in a sentence a reviewer can check against the CFR. */
  subject: string;
}

/**
 * Ordered most specific first: the first match wins, so a narrow part beats a wider range that
 * happens to contain it.
 */
const MAPPINGS: readonly TradeMapping[] = [
  // --- EPA, where the part is about one identifiable thing -------------------------------------
  {
    title: 40,
    parts: [745, 745],
    trades: ["painting", "drywall_insulation"],
    confidence: "certain",
    subject: "Lead-based paint activities and renovation",
  },
  {
    title: 40,
    parts: [280, 282],
    trades: ["environmental_remediation", "site_preparation"],
    confidence: "certain",
    subject: "Underground storage tanks, and state programmes approved in lieu of the federal one",
  },
  {
    title: 40,
    parts: [257, 258],
    trades: ["environmental_remediation", "site_preparation"],
    confidence: "certain",
    subject: "Solid waste disposal criteria, including coal combustion residuals",
  },
  {
    title: 40,
    parts: [61, 61],
    trades: ["environmental_remediation"],
    confidence: "certain",
    subject: "National emission standards for hazardous air pollutants, including asbestos",
  },
  {
    title: 40,
    parts: [82, 82],
    trades: ["hvac"],
    confidence: "certain",
    subject: "Protection of stratospheric ozone: refrigerant handling and technician certification",
  },
  {
    title: 40,
    parts: [141, 143],
    trades: ["plumbing", "water_sewer"],
    confidence: "certain",
    subject: "National primary and secondary drinking water regulations",
  },

  // --- OSHA ------------------------------------------------------------------------------------
  {
    title: 29,
    parts: [1926, 1926],
    trades: ["site_preparation", "concrete", "structural_steel", "welding", "roofing", "electrical"],
    confidence: "certain",
    subject: "Safety and health regulations for construction",
  },

  // --- DOE efficiency standards ----------------------------------------------------------------
  {
    title: 10,
    parts: [430, 431],
    trades: ["hvac", "plumbing"],
    confidence: "certain",
    subject: "Energy conservation standards for appliances and commercial equipment",
  },

  // --- Pipelines ---------------------------------------------------------------------------------
  {
    title: 49,
    parts: [192, 193],
    trades: ["plumbing", "welding"],
    confidence: "certain",
    subject: "Transportation of natural gas by pipeline: minimum safety standards",
  },
  {
    title: 49,
    parts: [195, 195],
    trades: ["plumbing", "welding"],
    confidence: "certain",
    subject: "Transportation of hazardous liquids by pipeline",
  },

  // --- Corps permits -----------------------------------------------------------------------------
  {
    title: 33,
    parts: [320, 332],
    trades: ["site_preparation", "water_sewer"],
    confidence: "likely",
    subject: "Army Corps regulatory programme: dredge-and-fill permits",
  },

  // --- Manufactured housing construction standards ------------------------------------------------
  {
    title: 24,
    parts: [3280, 3285],
    trades: ["drywall_insulation", "electrical", "plumbing", "hvac"],
    confidence: "likely",
    subject: "Manufactured home construction and safety standards",
  },

  // --- Domestic content ----------------------------------------------------------------------------
  {
    title: 2,
    parts: [184, 184],
    trades: ["structural_steel", "concrete"],
    confidence: "likely",
    subject: "Build America, Buy America: domestic content for construction materials",
  },
];

export interface TradeMapResult {
  trades: TradeSlug[];
  confidence: MapConfidence;
  /** Every part that contributed, for the record written onto the policy. */
  rationale: string;
}

const toNumber = (value: string | null): number | null => {
  if (value === null) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) ? parsed : null;
};

/**
 * Trades implied by a document's citations, or `null` when the table says nothing about any of
 * them. Confidence is the **weakest** of the matches: a rule touching one certain part and one
 * merely likely part is only as promotable as its weakest claim.
 */
export function mapCitationsToTrades(
  citations: ReadonlyArray<{ title: string | null; part: string | null }>,
): TradeMapResult | null {
  const hits: Array<{ mapping: TradeMapping; cited: string }> = [];

  for (const citation of citations) {
    const titleNumber = toNumber(citation.title);
    const partNumber = toNumber(citation.part);
    if (titleNumber === null || partNumber === null) continue;

    const mapping = MAPPINGS.find(
      (entry) => entry.title === titleNumber && partNumber >= entry.parts[0] && partNumber <= entry.parts[1],
    );
    if (mapping !== undefined) hits.push({ mapping, cited: `${titleNumber} CFR ${partNumber}` });
  }

  if (hits.length === 0) return null;

  const trades = [...new Set(hits.flatMap((hit) => hit.mapping.trades))].sort();
  const confidence: MapConfidence = hits.every((hit) => hit.mapping.confidence === "certain") ? "certain" : "likely";
  const rationale = hits
    .map((hit) => `${hit.cited} — ${hit.mapping.subject}`)
    .filter((value, index, all) => all.indexOf(value) === index)
    .join("; ");

  return { trades, confidence, rationale };
}

/** Every mapping, for the CLI to print so the table can be audited without reading the source. */
export function describeTradeMap(): Array<{ cfr: string; subject: string; trades: string; confidence: string }> {
  return MAPPINGS.map((mapping) => ({
    cfr:
      mapping.parts[0] === mapping.parts[1]
        ? `${mapping.title} CFR ${mapping.parts[0]}`
        : `${mapping.title} CFR ${mapping.parts[0]}–${mapping.parts[1]}`,
    subject: mapping.subject,
    trades: mapping.trades.join(", "),
    confidence: mapping.confidence,
  }));
}
