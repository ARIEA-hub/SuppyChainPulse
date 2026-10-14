/**
 * Parsing OFAC's published sanctions files into the cached denied-party shape.
 *
 * The files are the legacy flat exports from the Sanctions List Service: `SDN.CSV` (one row per
 * designated party) and `ALT.CSV` (alternate spellings). They are plain, stable and need no key,
 * which is why they are the ingestion path rather than the Advanced Sanctions Data Model.
 *
 * Four details in this data are easy to get wrong, and each one would quietly lose designations:
 *
 *   1. **`-0-` is OFAC's null**, written with a trailing space. Treated literally it becomes a
 *      contractor's "name" or a programme called "-0-".
 *   2. **Names contain commas.** `SDN.CSV` is genuinely quoted CSV, so splitting on commas
 *      mis-parses "ANGLO-CARIBBEAN CO., LTD." and shifts every later column. The parser below
 *      handles quoting properly for that reason.
 *   3. **Programmes are packed into one field** separated by `] [` — "IRAN] [SDGT] [IRGC] [IFSR"
 *      is four programmes, not one.
 *   4. **Identifiers live in prose** in the Remarks field: "Registration ID 17317105 (Serbia); Tax
 *      ID No. 100036386 (Serbia); juice manufacturer." They are the strongest screening signal
 *      available, since an identifier match has no namesake problem, so they are worth extracting
 *      properly rather than ignoring.
 *
 * One mapping is counter-intuitive and was checked against the real file: OFAC's **"Legal Entity
 * Number" is where actual ISO 17442 LEIs appear** (`253400V1H6ART1UQ0N98`), while the bare token
 * "LEI" occurs only inside company names like "LEI SININDA". So the label is read as an LEI when the
 * value has the right shape and recorded as a registration number otherwise — never the reverse.
 */

/** OFAC's placeholder for an absent value. */
const NULL_TOKEN = "-0-";

export interface SdnEntry {
  entNum: string;
  name: string;
  /** 'individual', 'vessel', 'aircraft', or entity when OFAC leaves the type null. */
  partyType: "entity" | "individual" | "vessel" | "aircraft" | "unknown";
  programs: string[];
  remarks: string | null;
}

export interface AltEntry {
  entNum: string;
  name: string;
  nameType: "aka" | "fka" | "transliteration" | "low_quality_aka";
}

export type IdentifierType = "tax_id" | "vat" | "lei" | "registration" | "passport" | "national_id" | "other";

export interface ParsedIdentifier {
  idType: IdentifierType;
  value: string;
}

/**
 * RFC 4180 CSV: quoted fields, `""` for a literal quote, commas and newlines inside quotes. Written
 * out rather than taken as a dependency, the way `lib/geo/shapefile.ts` parses its own format.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let started = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      quoted = true;
      started = true;
      continue;
    }
    if (char === ",") {
      row.push(field);
      field = "";
      started = true;
      continue;
    }
    if (char === "\r") continue;
    if (char === "\n") {
      if (started || field !== "" || row.length > 0) {
        row.push(field);
        rows.push(row);
      }
      row = [];
      field = "";
      started = false;
      continue;
    }
    field += char;
    started = true;
  }

  if (started || field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** `-0-` (with whatever spacing) means absent. */
export function cleanField(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === "" || trimmed === NULL_TOKEN ? null : trimmed;
}

function partyTypeOf(raw: string | null): SdnEntry["partyType"] {
  if (raw === null) return "entity"; // OFAC leaves the type null for entities.
  const normalised = raw.toLowerCase();
  if (normalised === "individual") return "individual";
  if (normalised === "vessel") return "vessel";
  if (normalised === "aircraft") return "aircraft";
  return "unknown";
}

/** Columns: ent_num, name, type, programs, title, call sign, vessel fields..., remarks. */
export function parseSdnCsv(text: string): SdnEntry[] {
  const entries: SdnEntry[] = [];
  for (const row of parseCsv(text)) {
    const entNum = cleanField(row[0]);
    const name = cleanField(row[1]);
    if (entNum === null || name === null) continue;
    const programs = cleanField(row[3]);
    entries.push({
      entNum,
      name,
      partyType: partyTypeOf(cleanField(row[2])),
      // "IRAN] [SDGT] [IRGC] [IFSR" is four programmes in one field.
      programs: programs === null ? [] : programs.split("] [").map((part) => part.replace(/[[\]]/g, "").trim()).filter(Boolean),
      remarks: cleanField(row[11]),
    });
  }
  return entries;
}

const ALT_TYPES: Record<string, AltEntry["nameType"]> = {
  aka: "aka",
  fka: "fka",
  nka: "aka",
};

/** Columns: ent_num, alt_num, alt_type, alt_name, alt_remarks. */
export function parseAltCsv(text: string): AltEntry[] {
  const entries: AltEntry[] = [];
  for (const row of parseCsv(text)) {
    const entNum = cleanField(row[0]);
    const name = cleanField(row[3]);
    if (entNum === null || name === null) continue;
    const rawType = (cleanField(row[2]) ?? "aka").toLowerCase();
    entries.push({ entNum, name, nameType: ALT_TYPES[rawType] ?? "low_quality_aka" });
  }
  return entries;
}

/**
 * Identifier labels as they appear in Remarks, longest first so "Business Registration Number" is
 * not truncated to "Registration Number".
 */
const IDENTIFIER_LABELS: Array<{ label: string; idType: IdentifierType }> = [
  { label: "Business Registration Document", idType: "registration" },
  { label: "Business Registration Number", idType: "registration" },
  { label: "Commercial Registry Number", idType: "registration" },
  { label: "Public Registration Number", idType: "registration" },
  { label: "Registration Number", idType: "registration" },
  { label: "Enterprise Number", idType: "registration" },
  { label: "Company Number", idType: "registration" },
  { label: "Registration ID", idType: "registration" },
  // Where real ISO 17442 LEIs appear; validated below before being trusted as one.
  { label: "Legal Entity Number", idType: "lei" },
  { label: "D-U-N-S Number", idType: "other" },
  { label: "V.A.T. Number", idType: "vat" },
  { label: "Tax ID No.", idType: "tax_id" },
  { label: "National ID No.", idType: "national_id" },
  { label: "Cedula No.", idType: "national_id" },
  { label: "Passport", idType: "passport" },
];

/** ISO 17442: 20 characters, the last two a check pair. */
const LEI_PATTERN = /^[A-Z0-9]{18}[0-9]{2}$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pull identifiers out of the Remarks prose.
 *
 * A value runs until a semicolon, an opening bracket (the issuing country) or the end of the field.
 * A trailing full stop is sentence punctuation, not part of the number.
 */
export function extractIdentifiers(remarks: string | null): ParsedIdentifier[] {
  if (remarks === null) return [];
  const found: ParsedIdentifier[] = [];
  const seen = new Set<string>();

  for (const { label, idType } of IDENTIFIER_LABELS) {
    const pattern = new RegExp(`${escapeRegExp(label)}\\s+([^;(]+)`, "g");
    for (const match of remarks.matchAll(pattern)) {
      const value = match[1].trim().replace(/[.,]+$/, "").trim();
      if (value === "" || value.length > 64) continue;

      // "Legal Entity Number" only means an LEI when the value is shaped like one; otherwise it is
      // a company registration number, and recording it as an LEI would be a false precision the
      // database would reject anyway.
      const resolved: IdentifierType =
        idType === "lei" && !LEI_PATTERN.test(value.toUpperCase().replace(/\s+/g, "")) ? "registration" : idType;

      const key = `${resolved}:${value.toUpperCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ idType: resolved, value });
    }
  }
  return found;
}

export interface OfacParty {
  sourceUid: string;
  partyType: SdnEntry["partyType"];
  primaryName: string;
  programs: string[];
  names: Array<{ name: string; nameType: "primary" | AltEntry["nameType"] }>;
  identifiers: ParsedIdentifier[];
  remarks: string | null;
}

/** Join the two files into one party per designation, primary name first. */
export function buildOfacParties(sdnCsv: string, altCsv: string): OfacParty[] {
  const aliases = new Map<string, AltEntry[]>();
  for (const alt of parseAltCsv(altCsv)) {
    const list = aliases.get(alt.entNum);
    if (list === undefined) aliases.set(alt.entNum, [alt]);
    else list.push(alt);
  }

  return parseSdnCsv(sdnCsv).map((entry) => ({
    sourceUid: entry.entNum,
    partyType: entry.partyType,
    primaryName: entry.name,
    programs: entry.programs,
    remarks: entry.remarks,
    identifiers: extractIdentifiers(entry.remarks),
    names: [
      { name: entry.name, nameType: "primary" as const },
      ...(aliases.get(entry.entNum) ?? []).map((alt) => ({ name: alt.name, nameType: alt.nameType })),
    ],
  }));
}
