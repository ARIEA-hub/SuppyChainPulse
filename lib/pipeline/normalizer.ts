/**
 * Trade vocabulary normalisation — colloquial field language to canonical NAICS codes and platform
 * trade slugs.
 *
 * Municipal permits and bid notices are written by people, not taxonomies: "need sparkies and dirt
 * work for the substation pad". Matching (`required_trades` against `contractors.primary_trade`)
 * compares exact slugs, and embeddings of slang drift from embeddings of the trade it names. This
 * module is the single source of truth for the vocabulary; ingestion runs every signal through it
 * before anything is embedded or persisted.
 *
 * Design rules:
 *   - **Longest phrase wins.** "hvac replacement" is one match, not "hvac" plus noise, and "dirt
 *     work" does not also fire a generic "work".
 *   - **Ambiguity is reported, never guessed.** "mud" is concrete to a flatwork crew and joint
 *     compound to a drywaller; "ac" is air conditioning or alternating current. Such terms are
 *     returned in `ambiguous` for review instead of being silently assigned to one trade.
 *   - **Nothing is dropped silently.** A phrase that names a trade outside the vocabulary
 *     ("chippies", "elevator installers", "paving contractor") is returned in `unrecognized`, so a
 *     signal cannot be stored with half its trades quietly missing. See `UNSUPPORTED_TRADES` and
 *     `TRADE_ROLE_NOUNS` for how such phrases are found.
 *   - **Deterministic output.** Categories and codes are sorted and de-duplicated, so two signals
 *     naming the same trades produce byte-identical canonical text — and identical canonical
 *     embeddings (see `lib/embeddings/composite.ts`).
 *
 * NAICS codes are from the 2022 NAICS manual.
 */

export interface TradeCategory {
  /** Platform slug — the value stored in `required_trades` / `primary_trade`. */
  slug: string;
  /** NAICS 2022 six-digit code. */
  naics: string;
  naicsTitle: string;
  label: string;
}

const category = (slug: string, naics: string, naicsTitle: string, label: string): TradeCategory => ({
  slug,
  naics,
  naicsTitle,
  label,
});

export const TRADE_CATEGORIES = {
  electrical: category("electrical", "238210", "Electrical Contractors and Other Wiring Installation Contractors", "Electrical"),
  high_voltage_electrical: category(
    "high_voltage_electrical",
    "238210",
    "Electrical Contractors and Other Wiring Installation Contractors",
    "High-voltage electrical (switchgear, substations, transformers)",
  ),
  power_line: category(
    "power_line",
    "237130",
    "Power and Communication Line and Related Structures Construction",
    "Power and communication line work",
  ),
  hvac: category("hvac", "238220", "Plumbing, Heating, and Air-Conditioning Contractors", "HVAC"),
  liquid_cooling: category(
    "liquid_cooling",
    "238220",
    "Plumbing, Heating, and Air-Conditioning Contractors",
    "Data-center liquid cooling",
  ),
  plumbing: category("plumbing", "238220", "Plumbing, Heating, and Air-Conditioning Contractors", "Plumbing and pipefitting"),
  site_preparation: category("site_preparation", "238910", "Site Preparation Contractors", "Site preparation and earthwork"),
  concrete: category("concrete", "238110", "Poured Concrete Foundation and Structure Contractors", "Concrete"),
  structural_steel: category("structural_steel", "238120", "Structural Steel and Precast Concrete Contractors", "Structural steel and rebar"),
  masonry: category("masonry", "238140", "Masonry Contractors", "Masonry"),
  roofing: category("roofing", "238160", "Roofing Contractors", "Roofing"),
  drywall_insulation: category("drywall_insulation", "238310", "Drywall and Insulation Contractors", "Drywall and insulation"),
  painting: category("painting", "238320", "Painting and Wall Covering Contractors", "Painting and coatings"),
  welding: category("welding", "238190", "Other Foundation, Structure, and Building Exterior Contractors", "Welding (on-site)"),
  water_sewer: category("water_sewer", "237110", "Water and Sewer Line and Related Structures Construction", "Water and sewer lines"),
  environmental_remediation: category("environmental_remediation", "562910", "Remediation Services", "Environmental remediation"),
  cnc_machining: category("cnc_machining", "332710", "Machine Shops", "CNC machining"),
} as const satisfies Record<string, TradeCategory>;

export type TradeSlug = keyof typeof TRADE_CATEGORIES;

/**
 * Phrase -> trade. Plurals ending in "s"/"es" are matched automatically; irregular plurals
 * ("linemen", "sparkies") are listed explicitly. Each category's own label words are included so
 * already-canonical input maps to itself.
 */
const LEXICON: ReadonlyArray<readonly [string, TradeSlug]> = [
  // electrical
  ["sparky", "electrical"],
  ["sparkie", "electrical"],
  ["sparkies", "electrical"],
  ["electrician", "electrical"],
  ["electrical", "electrical"],
  ["electrical contractor", "electrical"],
  ["wireman", "electrical"],
  ["wiremen", "electrical"],
  ["wiring", "electrical"],
  ["rewire", "electrical"],
  ["rewiring", "electrical"],
  ["pull wire", "electrical"],
  ["conduit", "electrical"],
  // high-voltage electrical
  ["high voltage", "high_voltage_electrical"],
  ["high-voltage", "high_voltage_electrical"],
  ["high voltage electrical", "high_voltage_electrical"],
  ["medium voltage", "high_voltage_electrical"],
  ["hv", "high_voltage_electrical"],
  ["switchgear", "high_voltage_electrical"],
  ["substation", "high_voltage_electrical"],
  ["transformer install", "high_voltage_electrical"],
  ["transformer installation", "high_voltage_electrical"],
  // power line
  ["lineman", "power_line"],
  ["linemen", "power_line"],
  ["line work", "power_line"],
  ["transmission line", "power_line"],
  ["distribution line", "power_line"],
  ["power line", "power_line"],
  // hvac
  ["hvac", "hvac"],
  ["hvac replacement", "hvac"],
  ["hvac install", "hvac"],
  ["air conditioning", "hvac"],
  ["air-conditioning", "hvac"],
  ["a/c", "hvac"],
  ["heat pump", "hvac"],
  ["ductwork", "hvac"],
  ["duct work", "hvac"],
  ["tin knocker", "hvac"],
  ["tinknocker", "hvac"],
  ["sheet metal", "hvac"],
  ["chiller", "hvac"],
  ["rooftop unit", "hvac"],
  ["rtu", "hvac"],
  ["mechanical contractor", "hvac"],
  // liquid cooling
  ["liquid cooling", "liquid_cooling"],
  ["immersion cooling", "liquid_cooling"],
  ["submersion cooling", "liquid_cooling"],
  ["liquid submersion cooling", "liquid_cooling"],
  ["direct-to-chip", "liquid_cooling"],
  ["direct to chip", "liquid_cooling"],
  ["coolant distribution", "liquid_cooling"],
  ["cdu", "liquid_cooling"],
  ["data center cooling", "liquid_cooling"],
  // plumbing
  ["plumber", "plumbing"],
  ["plumbing", "plumbing"],
  ["pipefitter", "plumbing"],
  ["pipe fitter", "plumbing"],
  ["pipefitting", "plumbing"],
  ["pipe fitting", "plumbing"],
  // site preparation
  ["dirt work", "site_preparation"],
  ["dirtwork", "site_preparation"],
  ["dirt guy", "site_preparation"],
  ["earthwork", "site_preparation"],
  ["earth work", "site_preparation"],
  ["excavation", "site_preparation"],
  ["excavating", "site_preparation"],
  ["grading", "site_preparation"],
  ["site work", "site_preparation"],
  ["sitework", "site_preparation"],
  ["site prep", "site_preparation"],
  ["site preparation", "site_preparation"],
  ["cut and fill", "site_preparation"],
  ["trenching", "site_preparation"],
  // concrete
  ["concrete", "concrete"],
  ["flatwork", "concrete"],
  ["flat work", "concrete"],
  ["footing", "concrete"],
  ["foundation pour", "concrete"],
  ["slab pour", "concrete"],
  // structural steel
  ["ironworker", "structural_steel"],
  ["iron worker", "structural_steel"],
  ["structural steel", "structural_steel"],
  ["steel erection", "structural_steel"],
  ["rebar", "structural_steel"],
  // masonry
  ["bricklayer", "masonry"],
  ["brick layer", "masonry"],
  ["mason", "masonry"],
  ["masonry", "masonry"],
  ["block work", "masonry"],
  ["blockwork", "masonry"],
  // roofing
  ["roofer", "roofing"],
  ["roofing", "roofing"],
  ["re-roof", "roofing"],
  ["reroof", "roofing"],
  // drywall and insulation
  ["drywall", "drywall_insulation"],
  ["drywaller", "drywall_insulation"],
  ["sheetrock", "drywall_insulation"],
  ["taper", "drywall_insulation"],
  ["insulation", "drywall_insulation"],
  ["insulator", "drywall_insulation"],
  // painting
  ["painter", "painting"],
  ["painting", "painting"],
  ["wall covering", "painting"],
  ["industrial coating", "painting"],
  // welding
  ["welder", "welding"],
  ["welding", "welding"],
  // water and sewer
  ["water main", "water_sewer"],
  ["sewer line", "water_sewer"],
  ["storm drain", "water_sewer"],
  ["water and sewer", "water_sewer"],
  // environmental remediation
  ["remediation", "environmental_remediation"],
  ["environmental remediation", "environmental_remediation"],
  ["abatement", "environmental_remediation"],
  ["asbestos abatement", "environmental_remediation"],
  ["lead abatement", "environmental_remediation"],
  ["hazmat cleanup", "environmental_remediation"],
  ["soil remediation", "environmental_remediation"],
  ["brownfield", "environmental_remediation"],
  // cnc machining
  ["machinist", "cnc_machining"],
  ["cnc", "cnc_machining"],
  ["machine shop", "cnc_machining"],
  ["machining", "cnc_machining"],
  ["cnc machining", "cnc_machining"],
];

/** Terms that plausibly mean more than one trade. Reported for review, never auto-assigned. */
const AMBIGUOUS: Readonly<Record<string, readonly TradeSlug[]>> = {
  mud: ["concrete", "drywall_insulation"],
  ac: ["hvac", "electrical"],
  rock: ["drywall_insulation", "site_preparation"],
  pipe: ["plumbing", "water_sewer"],
  utility: ["power_line", "water_sewer"],
  mechanical: ["hvac", "plumbing"],
};

/**
 * Real trades the platform vocabulary does not (yet) cover. Recognised so they can be reported by name
 * instead of vanishing; `naics` is a hint for whoever extends the vocabulary, taken from the official
 * 2022 NAICS index (census.gov/naics, 2022_NAICS_Index_File.xlsx).
 */
const UNSUPPORTED_TRADES: ReadonlyArray<readonly [phrase: string, trade: string, naics: string]> = [
  ...["carpenter", "carpentry", "chippy", "chippie", "joiner", "joinery", "framer", "framing", "finish carpentry"].map(
    (phrase) => [phrase, "Carpentry and framing", "238130 / 238350"] as const,
  ),
  ...["glazier", "glazing", "curtain wall", "storefront glazing"].map(
    (phrase) => [phrase, "Glass and glazing", "238150"] as const,
  ),
  ...["elevator installer", "elevator installation", "elevator constructor", "elevator mechanic", "escalator"].map(
    (phrase) => [phrase, "Elevator and escalator installation", "238290"] as const,
  ),
  ...["millwright", "machine rigging", "rigger", "rigging"].map(
    (phrase) => [phrase, "Millwright and machine rigging", "238290"] as const,
  ),
  ...["fire sprinkler", "sprinkler fitter", "sprinklerfitter", "fire protection"].map(
    (phrase) => [phrase, "Fire sprinkler installation", "238220"] as const,
  ),
  ...["crane operator", "crane rental", "crane service"].map(
    (phrase) => [phrase, "Crane rental with operator", "238990"] as const,
  ),
  ["boilermaker", "Boiler installation", "238220"],
  ...["flooring", "floor layer", "floor laying", "tile setter", "tiler", "tile installer", "terrazzo"].map(
    (phrase) => [phrase, "Flooring and tile", "238330 / 238340"] as const,
  ),
  ...["paving", "asphalt paving", "blacktop", "parking lot paving"].map(
    (phrase) => [phrase, "Paving", "237310 / 238990"] as const,
  ),
  ...["demolition", "demo contractor"].map(
    (phrase) => [phrase, "Demolition (NAICS groups it with site preparation)", "238910"] as const,
  ),
  ...["pile driving", "piling", "pile driver"].map((phrase) => [phrase, "Pile driving", "238910 / 237990"] as const),
  ...["landscaper", "landscaping"].map((phrase) => [phrase, "Landscaping", "561730"] as const),
  ...["fencing", "fence installer", "fence installation"].map((phrase) => [phrase, "Fencing", "238990"] as const),
  ...["scaffolding", "scaffolder"].map((phrase) => [phrase, "Scaffolding", "238990"] as const),
  ...["solar installer", "solar installation", "solar panel installation", "pv installer"].map(
    (phrase) => [phrase, "Solar panel installation", "238210"] as const,
  ),
  ...["low voltage", "structured cabling", "data cabling", "fiber optic", "fibre optic"].map(
    (phrase) => [phrase, "Low-voltage and fiber cabling", "238210 / 237130"] as const,
  ),
  ...["waterproofing", "caulking"].map((phrase) => [phrase, "Waterproofing", "238390"] as const),
  ...["heavy equipment operator", "equipment operator"].map(
    (phrase) => [phrase, "Heavy equipment operation", "depends on the work"] as const,
  ),
];

/**
 * Head nouns that make a phrase trade-shaped: "<something> installers", "<something> contractor". A
 * phrase built on one of these whose qualifier is not a known trade — "elevator installers", "paving
 * contractor" — is reported as unrecognised. Deliberately short: "operator", "tech" and "specialist"
 * are left out because "grid operator", "high tech" and "procurement specialist" are not trades.
 */
const TRADE_ROLE_NOUNS = [
  "installer",
  "fitter",
  "erector",
  "setter",
  "finisher",
  "mechanic",
  "technician",
  "contractor",
  "subcontractor",
  "crew",
  "tradesman",
  "tradesmen",
  "tradesperson",
  "tradespeople",
  "journeyman",
  "journeymen",
  "apprentice",
] as const;

/**
 * Words that qualify a role noun without naming a trade ("licensed contractor", "general
 * contractor", "two crews"). A role noun preceded only by these is not a trade phrase.
 */
const NON_TRADE_QUALIFIERS = new Set([
  // grammar
  "a", "an", "the", "and", "or", "of", "for", "to", "with", "on", "in", "at", "by", "from", "as", "plus", "per",
  "is", "are", "was", "were", "be", "will", "may", "must", "should", "shall", "can", "has", "have", "had",
  "we", "they", "you", "it", "our", "your", "their", "its", "this", "that", "these", "those", "who", "which",
  "all", "any", "some", "each", "every", "other", "another", "additional", "more", "several", "multiple", "no",
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "new", "existing", "also",
  // demand verbs
  "need", "needs", "needed", "seeking", "seek", "seeks", "require", "requires", "required", "wanted", "want",
  "hiring", "hire", "find", "finding", "looking", "engage", "engaging", "retain", "procure",
  // role and status qualifiers
  "general", "prime", "main", "principal", "lead", "specialty", "specialist", "trade", "trades", "sub", "gc",
  "construction", "building", "builder", "design", "build", "epc", "turnkey", "defense", "government",
  "federal", "state", "city", "county", "municipal", "public", "private", "local", "regional", "national",
  "qualified", "licensed", "certified", "bonded", "insured", "experienced", "skilled", "union", "nonunion",
  "non", "minority", "women", "woman", "owned", "small", "disadvantaged", "veteran", "approved", "registered",
  "prequalified", "pre", "selected", "successful", "awarded", "interested", "potential", "prospective",
  "preferred", "vetted", "reputable", "independent", "onsite", "site", "field", "night", "day", "shift",
]);

export interface UnrecognizedTradePhrase {
  /** The phrase as it appeared, after case/punctuation folding. */
  term: string;
  /** `outside_vocabulary`: a known trade the platform does not cover. `unknown_trade_phrase`: trade-shaped, unidentified. */
  reason: "outside_vocabulary" | "unknown_trade_phrase";
  /** For `outside_vocabulary`: which trade, and its NAICS 2022 code(s). */
  trade?: string;
  naics?: string;
}

export interface TradeMatch {
  /** The text as it appeared, after case/punctuation folding. */
  term: string;
  slug: TradeSlug;
}

export interface AmbiguousTerm {
  term: string;
  candidates: readonly TradeSlug[];
}

export interface NormalizedTrades {
  /** Sorted, de-duplicated platform slugs. */
  categories: TradeSlug[];
  /** Sorted, de-duplicated NAICS codes for those categories. */
  naics: string[];
  matches: TradeMatch[];
  ambiguous: AmbiguousTerm[];
  /**
   * Trade phrases found in the text that map to no platform category. Callers must not treat the
   * text as fully translated while this is non-empty.
   */
  unrecognized: UnrecognizedTradePhrase[];
}

/**
 * Clause punctuation becomes a "|" token, so no phrase, known or unknown, is read across a comma or a
 * sentence break ("slab, contractor to follow" is not a "slab contractor").
 */
export function fold(text: string): string {
  return ` ${text
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[.,;:!?()[\]{}"\n\r]+/g, " | ")
    // Hyphen and space are interchangeable ("dirt-work", "re-roof", "direct-to-chip"); both the lexicon
    // and the input pass through this fold, so they meet in the same form. "/" is kept for "a/c".
    .replace(/[^a-z0-9/|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CompiledTerm {
  phrase: string;
  pattern: RegExp;
}

function compile(phrase: string): CompiledTerm {
  const folded = fold(phrase).trim();
  // Word-bounded on both sides; an optional regular plural suffix.
  return { phrase: folded, pattern: new RegExp(`(?<![a-z0-9])${escapeRegExp(folded)}(?:e?s)?(?![a-z0-9])`, "g") };
}

// Longest first, so a longer phrase claims its span before any phrase nested inside it.
const COMPILED_LEXICON = LEXICON.map(([phrase, slug]) => ({ ...compile(phrase), slug })).sort(
  (a, b) => b.phrase.length - a.phrase.length,
);
const COMPILED_AMBIGUOUS = Object.entries(AMBIGUOUS).map(([phrase, candidates]) => ({ ...compile(phrase), candidates }));
const COMPILED_UNSUPPORTED = UNSUPPORTED_TRADES.map(([phrase, trade, naics]) => ({ ...compile(phrase), trade, naics })).sort(
  (a, b) => b.phrase.length - a.phrase.length,
);
const ROLE_NOUN_FORMS = new Set<string>(TRADE_ROLE_NOUNS.flatMap((noun) => [noun, `${noun}s`, `${noun}es`]));
/** How many words before a role noun are read as its qualifier ("fire sprinkler fitters"). */
const MAX_QUALIFIER_WORDS = 2;

function overlaps(spans: Array<[number, number]>, start: number, end: number): boolean {
  return spans.some(([s, e]) => start < e && end > s);
}

/** Map free text to canonical trade tags. */
export function normalizeTradeText(text: string): NormalizedTrades {
  const folded = fold(text);
  const claimed: Array<[number, number]> = [];
  const matches: TradeMatch[] = [];

  for (const { pattern, slug } of COMPILED_LEXICON) {
    pattern.lastIndex = 0;
    for (const hit of folded.matchAll(pattern)) {
      const start = hit.index;
      const end = start + hit[0].length;
      if (overlaps(claimed, start, end)) continue;
      claimed.push([start, end]);
      matches.push({ term: hit[0], slug });
    }
  }

  const ambiguous: AmbiguousTerm[] = [];
  for (const { pattern, candidates } of COMPILED_AMBIGUOUS) {
    pattern.lastIndex = 0;
    for (const hit of folded.matchAll(pattern)) {
      // Inside an unambiguous phrase ("mechanical contractor") the term is already resolved.
      if (overlaps(claimed, hit.index, hit.index + hit[0].length)) continue;
      if (!ambiguous.some((entry) => entry.term === hit[0])) ambiguous.push({ term: hit[0], candidates });
    }
  }

  const ambiguousSpans: Array<[number, number]> = [];
  for (const { pattern } of COMPILED_AMBIGUOUS) {
    pattern.lastIndex = 0;
    for (const hit of folded.matchAll(pattern)) ambiguousSpans.push([hit.index, hit.index + hit[0].length]);
  }

  // Known trades outside the vocabulary are reported by name. They claim their span so the generic
  // role-noun pass below does not report "elevator installer" a second time.
  const unrecognized: UnrecognizedTradePhrase[] = [];
  const reported = new Set<string>();
  for (const { pattern, trade, naics } of COMPILED_UNSUPPORTED) {
    pattern.lastIndex = 0;
    for (const hit of folded.matchAll(pattern)) {
      const start = hit.index;
      const end = start + hit[0].length;
      if (overlaps(claimed, start, end)) continue;
      claimed.push([start, end]);
      const term = hit[0].trim();
      if (!reported.has(term)) {
        reported.add(term);
        unrecognized.push({ term, reason: "outside_vocabulary", trade, naics });
      }
    }
  }

  // Trade-shaped phrases nobody listed: "<qualifier> <role noun>" whose qualifier is not a known trade.
  const tokens = [...folded.matchAll(/[a-z0-9/]+|\|/g)].map((m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
  tokens.forEach((token, index) => {
    if (!ROLE_NOUN_FORMS.has(token.text)) return;
    let first = index;
    while (
      first > 0 &&
      index - (first - 1) <= MAX_QUALIFIER_WORDS &&
      tokens[first - 1].text !== "|" &&
      !NON_TRADE_QUALIFIERS.has(tokens[first - 1].text) &&
      !ROLE_NOUN_FORMS.has(tokens[first - 1].text) &&
      !/^[0-9]+$/.test(tokens[first - 1].text)
    ) {
      first -= 1;
    }
    if (first === index) return; // a bare "contractor", or only non-trade qualifiers before it
    const start = tokens[first].start;
    if (overlaps(claimed, start, token.end) || overlaps(ambiguousSpans, start, token.end)) return;
    const term = tokens
      .slice(first, index + 1)
      .map((t) => t.text)
      .join(" ");
    if (!reported.has(term)) {
      reported.add(term);
      unrecognized.push({ term, reason: "unknown_trade_phrase" });
    }
  });

  const categories = [...new Set(matches.map((match) => match.slug))].sort();
  const naics = [...new Set(categories.map((slug) => TRADE_CATEGORIES[slug].naics))].sort();
  return { categories, naics, matches, ambiguous, unrecognized };
}

/** Human-readable list for error messages and review queues. */
export function describeUnrecognized(phrases: readonly UnrecognizedTradePhrase[]): string {
  return phrases
    .map((phrase) =>
      phrase.reason === "outside_vocabulary"
        ? `"${phrase.term}" (${phrase.trade}, NAICS ${phrase.naics}; not in the platform vocabulary)`
        : `"${phrase.term}" (unidentified trade phrase)`,
    )
    .join(", ");
}

export function isTradeSlug(value: string): value is TradeSlug {
  return Object.prototype.hasOwnProperty.call(TRADE_CATEGORIES, value);
}

/**
 * Canonicalise an explicit trade list, e.g. from a structured feed. Exact slugs pass through;
 * anything else is run through the lexicon. Values that map to nothing are returned in `unknown`
 * so the caller can refuse them rather than store a slug that will never match a contractor. So is a
 * value that maps only partly: "electrical and glazing" must not quietly become just `electrical`.
 */
export function canonicalizeTradeList(values: readonly string[]): { categories: TradeSlug[]; unknown: string[] } {
  const categories = new Set<TradeSlug>();
  const unknown: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (isTradeSlug(trimmed)) {
      categories.add(trimmed);
      continue;
    }
    const normalized = normalizeTradeText(trimmed.replace(/_/g, " "));
    if (normalized.categories.length === 0 || normalized.unrecognized.length > 0) unknown.push(value);
    normalized.categories.forEach((slug) => categories.add(slug));
  }
  return { categories: [...categories].sort(), unknown };
}

/**
 * The canonical side of the composite embedding. Deterministic: the same category set always yields
 * the same string, so the same canonical vector.
 *
 * The platform category label leads and the NAICS *title* is deliberately left out. NAICS is coarse:
 * 238220 covers HVAC, plumbing and data-center liquid cooling alike, so embedding its shared title
 * would pull "liquid submersion cooling" toward "general plumbing" — exactly the specialised-vs-generic
 * separation spec §10 test 3 requires. The code itself is kept as a token for traceability.
 */
export function canonicalEmbeddingText(categories: readonly TradeSlug[]): string {
  return [...new Set(categories)]
    .sort()
    .map((slug) => {
      const entry = TRADE_CATEGORIES[slug];
      return `Trade category: ${entry.label}. NAICS ${entry.naics}.`;
    })
    .join("\n");
}

export function naicsFor(categories: readonly TradeSlug[]): string[] {
  return [...new Set(categories.map((slug) => TRADE_CATEGORIES[slug].naics))].sort();
}
