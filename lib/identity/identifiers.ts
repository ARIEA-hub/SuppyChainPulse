/**
 * Statutory and financial identifier validation, with the real check digits.
 *
 * A format check is close to worthless on its own: `27AAPFU0939F1ZX` looks exactly like a GSTIN and
 * is not one. Where an identifier carries a published checksum — GSTIN, LEI — it is computed here,
 * so a typo or an invented number is caught at the moment somebody types it rather than at the
 * moment an invoice is rejected or a payment goes to a stranger.
 *
 * The second idea is **corroboration**. Indian identifiers are deliberately interlocking: a GSTIN
 * embeds the holder's PAN at positions 3-12, a CIN embeds it at 18-21... so a counterparty who
 * supplies both can be checked against themselves. Two documents that disagree is a far stronger
 * signal than either being malformed, and it is free to detect.
 *
 * What this cannot do, and does not pretend to:
 *
 *   - **Existence.** A GSTIN can be perfectly formed, pass its checksum and belong to nobody. Only
 *     the GST portal knows. The same is true of PAN, TAN and CIN.
 *   - **Ownership.** Only a penny-drop (a tiny credited payment) proves a bank account belongs to
 *     the name on the invoice. Nothing computable substitutes for it.
 *   - **Status.** Registered-but-cancelled is invisible here.
 *
 * So every result carries `confidence`: `structural` means the number is internally consistent,
 * nothing more. Treating that as verification is the mistake this module exists to make obvious.
 */

export type IdentifierKind =
  | "gstin"
  | "pan"
  | "tan"
  | "cin"
  | "iec"
  | "udyam"
  | "ifsc"
  | "bank_account"
  | "lei"
  | "ein"
  | "duns"
  | "vat_eu";

export type Confidence =
  /** Format only; no checksum exists to verify. */
  | "format"
  /** Format plus a published check digit that passes. */
  | "checksum"
  /** Checked against an external register. Nothing here returns this yet. */
  | "verified";

export interface IdentifierResult {
  kind: IdentifierKind;
  ok: boolean;
  /** Canonical form: upper case, separators removed. Store this, not what was typed. */
  normalized: string;
  confidence: Confidence;
  /** Why it failed, in words a non-specialist can act on. */
  issues: string[];
  /** Anything the identifier reveals about itself: embedded PAN, state, entity type. */
  facts: Record<string, string>;
}

/** Upper case, strip anything that is not a letter or digit. */
export function normalizeIdentifier(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function fail(kind: IdentifierKind, normalized: string, issue: string, facts: Record<string, string> = {}): IdentifierResult {
  return { kind, ok: false, normalized, confidence: "format", issues: [issue], facts };
}

// ---------------------------------------------------------------------------------------------------------------------
// India — GST state codes
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The first two digits of a GSTIN are the state code from the 2011 census list. Out-of-range codes
 * are the commonest sign of a fabricated number, so they are enumerated rather than range-checked.
 */
export const GST_STATE_CODES: Record<string, string> = {
  "01": "Jammu and Kashmir",
  "02": "Himachal Pradesh",
  "03": "Punjab",
  "04": "Chandigarh",
  "05": "Uttarakhand",
  "06": "Haryana",
  "07": "Delhi",
  "08": "Rajasthan",
  "09": "Uttar Pradesh",
  "10": "Bihar",
  "11": "Sikkim",
  "12": "Arunachal Pradesh",
  "13": "Nagaland",
  "14": "Manipur",
  "15": "Mizoram",
  "16": "Tripura",
  "17": "Meghalaya",
  "18": "Assam",
  "19": "West Bengal",
  "20": "Jharkhand",
  "21": "Odisha",
  "22": "Chhattisgarh",
  "23": "Madhya Pradesh",
  "24": "Gujarat",
  "25": "Daman and Diu",
  "26": "Dadra and Nagar Haveli and Daman and Diu",
  "27": "Maharashtra",
  "28": "Andhra Pradesh (old)",
  "29": "Karnataka",
  "30": "Goa",
  "31": "Lakshadweep",
  "32": "Kerala",
  "33": "Tamil Nadu",
  "34": "Puducherry",
  "35": "Andaman and Nicobar Islands",
  "36": "Telangana",
  "37": "Andhra Pradesh",
  "38": "Ladakh",
  "97": "Other territory",
  "99": "Centre jurisdiction",
};

/** The fourth character of a PAN says what kind of holder it is. */
export const PAN_ENTITY_TYPES: Record<string, string> = {
  P: "Individual",
  C: "Company",
  H: "Hindu Undivided Family",
  F: "Firm or LLP",
  A: "Association of Persons",
  T: "Trust",
  B: "Body of Individuals",
  L: "Local Authority",
  J: "Artificial Juridical Person",
  G: "Government",
};

// ---------------------------------------------------------------------------------------------------------------------
// PAN
// ---------------------------------------------------------------------------------------------------------------------

const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

/**
 * PAN has no published check digit, so this is structure plus the one semantic rule that is public:
 * the fourth character is the holder type. A PAN whose fourth character is not on that list is not
 * merely unusual, it is malformed.
 */
export function validatePan(input: string): IdentifierResult {
  const normalized = normalizeIdentifier(input);
  if (normalized.length !== 10) {
    return fail("pan", normalized, `A PAN has 10 characters; this has ${normalized.length}.`);
  }
  if (!PAN_PATTERN.test(normalized)) {
    return fail("pan", normalized, "A PAN is five letters, four digits, then a letter (AAAAA9999A).");
  }
  const entityCode = normalized[3];
  const entityType = PAN_ENTITY_TYPES[entityCode];
  if (entityType === undefined) {
    return fail("pan", normalized, `'${entityCode}' is not a valid holder type in the fourth position.`, {
      entityCode,
    });
  }
  return {
    kind: "pan",
    ok: true,
    normalized,
    // No public checksum exists, so a well-formed PAN is still only structurally sound.
    confidence: "format",
    issues: [],
    facts: { entityType, entityCode, surnameInitial: normalized[4] },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// GSTIN
// ---------------------------------------------------------------------------------------------------------------------

const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const CHECKSUM_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/**
 * The GSTIN check character, per the GSTN specification.
 *
 * Each of the first fourteen characters takes its value in base 36. Positions alternate a weight of
 * 1 and 2 (the first character has weight 1). Each product is reduced by adding its quotient and
 * remainder over 36 — the base-36 equivalent of the digit-sum step in Luhn — and the check character
 * is whatever brings the total to a multiple of 36.
 */
export function gstinCheckCharacter(first14: string): string {
  let total = 0;
  for (let index = 0; index < 14; index += 1) {
    const value = CHECKSUM_ALPHABET.indexOf(first14[index]);
    if (value === -1) return "";
    const weight = (index % 2) + 1;
    const product = value * weight;
    total += Math.floor(product / 36) + (product % 36);
  }
  return CHECKSUM_ALPHABET[(36 - (total % 36)) % 36];
}

/**
 * Validates structure, state code, the embedded PAN and the check character.
 *
 * This is the one identifier here where a wrong digit is genuinely caught: the checksum rejects
 * roughly 35 of every 36 random corruptions.
 */
export function validateGstin(input: string): IdentifierResult {
  const normalized = normalizeIdentifier(input);
  if (normalized.length !== 15) {
    return fail("gstin", normalized, `A GSTIN has 15 characters; this has ${normalized.length}.`);
  }
  if (!GSTIN_PATTERN.test(normalized)) {
    return fail(
      "gstin",
      normalized,
      "A GSTIN is two digits, then a PAN, then an entity digit, then Z, then a check character.",
    );
  }

  const stateCode = normalized.slice(0, 2);
  const state = GST_STATE_CODES[stateCode];
  if (state === undefined) {
    return fail("gstin", normalized, `'${stateCode}' is not a GST state code.`, { stateCode });
  }

  const embeddedPan = normalized.slice(2, 12);
  const pan = validatePan(embeddedPan);
  if (!pan.ok) {
    return fail("gstin", normalized, `The PAN inside this GSTIN is not valid: ${pan.issues[0]}`, {
      stateCode,
      state,
      embeddedPan,
    });
  }

  const expected = gstinCheckCharacter(normalized.slice(0, 14));
  if (normalized[14] !== expected) {
    return fail(
      "gstin",
      normalized,
      "The check character does not match the rest of the number — usually a typo or an invented GSTIN.",
      { stateCode, state, embeddedPan },
    );
  }

  return {
    kind: "gstin",
    ok: true,
    normalized,
    confidence: "checksum",
    issues: [],
    facts: {
      stateCode,
      state,
      embeddedPan,
      entityType: pan.facts.entityType,
      registrationNumber: normalized[12],
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// TAN, CIN, IEC, UDYAM
// ---------------------------------------------------------------------------------------------------------------------

const TAN_PATTERN = /^[A-Z]{4}[0-9]{5}[A-Z]$/;

/** TAN: the number quoted on every TDS deduction. Four letters, five digits, a letter. */
export function validateTan(input: string): IdentifierResult {
  const normalized = normalizeIdentifier(input);
  if (!TAN_PATTERN.test(normalized)) {
    return fail("tan", normalized, "A TAN is four letters, five digits, then a letter (AAAA99999A).");
  }
  return {
    kind: "tan",
    ok: true,
    normalized,
    confidence: "format",
    issues: [],
    facts: { cityCode: normalized.slice(0, 3), deductorInitial: normalized[3] },
  };
}

const CIN_PATTERN = /^([LU])([0-9]{5})([A-Z]{2})([0-9]{4})([A-Z]{3})([0-9]{6})$/;

/**
 * CIN, the MCA company number. It is a composite, so each part is checked and reported: listing
 * status, industry code, state, year of incorporation, ownership class, registration number.
 */
export function validateCin(input: string): IdentifierResult {
  const normalized = normalizeIdentifier(input);
  const match = CIN_PATTERN.exec(normalized);
  if (match === null) {
    return fail("cin", normalized, "A CIN is 21 characters, e.g. U72200KA2013PTC097389.");
  }
  const [, listing, industry, state, year, ownership, registration] = match;
  const incorporated = Number(year);
  const thisYear = new Date().getUTCFullYear();
  if (incorporated < 1850 || incorporated > thisYear) {
    return fail("cin", normalized, `The year of incorporation (${year}) is not plausible.`, { year });
  }
  return {
    kind: "cin",
    ok: true,
    normalized,
    confidence: "format",
    issues: [],
    facts: {
      listed: listing === "L" ? "Listed" : "Unlisted",
      industryCode: industry,
      stateCode: state,
      yearOfIncorporation: year,
      ownership,
      registrationNumber: registration,
    },
  };
}

/** IEC, for importers and exporters. Since 2017 it is the holder's PAN. */
export function validateIec(input: string): IdentifierResult {
  const pan = validatePan(input);
  return {
    ...pan,
    kind: "iec",
    issues: pan.ok ? [] : ["Since 2017 the IEC is the holder's PAN, and this is not a valid PAN."],
  };
}

const UDYAM_PATTERN = /^UDYAM([A-Z]{2})([0-9]{2})([0-9]{7})$/;

/** UDYAM, the MSME registration — relevant because MSME status changes statutory payment terms. */
export function validateUdyam(input: string): IdentifierResult {
  const normalized = normalizeIdentifier(input);
  const match = UDYAM_PATTERN.exec(normalized);
  if (match === null) {
    return fail("udyam", normalized, "A UDYAM number looks like UDYAM-KA-03-0123456.");
  }
  return {
    kind: "udyam",
    ok: true,
    normalized,
    confidence: "format",
    issues: [],
    facts: { stateCode: match[1], districtCode: match[2], serial: match[3] },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Banking
// ---------------------------------------------------------------------------------------------------------------------

const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;

/** IFSC: four letters for the bank, a reserved zero, then the branch. The zero is the usual typo. */
export function validateIfsc(input: string): IdentifierResult {
  const normalized = normalizeIdentifier(input);
  if (normalized.length !== 11) {
    return fail("ifsc", normalized, `An IFSC has 11 characters; this has ${normalized.length}.`);
  }
  if (normalized[4] !== "0") {
    return fail("ifsc", normalized, "The fifth character of an IFSC is always zero.", {
      bankCode: normalized.slice(0, 4),
    });
  }
  if (!IFSC_PATTERN.test(normalized)) {
    return fail("ifsc", normalized, "An IFSC is four letters, a zero, then six letters or digits.");
  }
  return {
    kind: "ifsc",
    ok: true,
    normalized,
    confidence: "format",
    issues: [],
    facts: { bankCode: normalized.slice(0, 4), branchCode: normalized.slice(5) },
  };
}

/**
 * Indian account numbers have no common checksum and vary from 9 to 18 digits by bank, so there is
 * little to verify structurally. This is said plainly rather than dressed up: the result is always
 * `format` confidence at best, and only a penny-drop proves the account belongs to the payee.
 */
export function validateBankAccount(input: string, ifsc?: string): IdentifierResult {
  const normalized = input.toUpperCase().replace(/[^0-9]/g, "");
  if (normalized.length < 9 || normalized.length > 18) {
    return fail(
      "bank_account",
      normalized,
      `Indian account numbers are 9 to 18 digits; this has ${normalized.length}.`,
    );
  }
  const issues: string[] = [];
  const facts: Record<string, string> = { digits: String(normalized.length) };
  if (ifsc !== undefined) {
    const branch = validateIfsc(ifsc);
    if (!branch.ok) issues.push(`The IFSC supplied with this account is not valid: ${branch.issues[0]}`);
    else facts.bankCode = branch.facts.bankCode;
  }
  return {
    kind: "bank_account",
    ok: issues.length === 0,
    normalized,
    confidence: "format",
    issues,
    facts,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// International
// ---------------------------------------------------------------------------------------------------------------------

/**
 * LEI check digits: ISO 7064 MOD 97-10, the same scheme as IBAN. Letters become two-digit numbers
 * (A=10 … Z=35) and the whole string taken as an integer must be congruent to 1 modulo 97.
 *
 * Computed digit by digit because a 20-character LEI exceeds the range of a double.
 */
export function leiChecksumPasses(normalized: string): boolean {
  let remainder = 0;
  for (const character of normalized) {
    const value = CHECKSUM_ALPHABET.indexOf(character);
    if (value === -1) return false;
    remainder = value < 10 ? (remainder * 10 + value) % 97 : (remainder * 100 + value) % 97;
  }
  return remainder === 1;
}

/** LEI (ISO 17442): 20 characters, the last two a MOD 97-10 check pair. */
export function validateLei(input: string): IdentifierResult {
  const normalized = normalizeIdentifier(input);
  if (normalized.length !== 20) {
    return fail("lei", normalized, `An LEI has 20 characters; this has ${normalized.length}.`);
  }
  if (!/^[A-Z0-9]{18}[0-9]{2}$/.test(normalized)) {
    return fail("lei", normalized, "An LEI is 18 letters or digits followed by two check digits.");
  }
  if (!leiChecksumPasses(normalized)) {
    return fail("lei", normalized, "The LEI check digits do not match the rest of the number.");
  }
  return {
    kind: "lei",
    ok: true,
    normalized,
    confidence: "checksum",
    issues: [],
    facts: { localOperatingUnit: normalized.slice(0, 4) },
  };
}

/** US EIN: nine digits with a prefix the IRS actually issues. */
export function validateEin(input: string): IdentifierResult {
  const normalized = input.replace(/[^0-9]/g, "");
  if (normalized.length !== 9) {
    return fail("ein", normalized, `An EIN has nine digits; this has ${normalized.length}.`);
  }
  // Campus prefixes the IRS has never assigned.
  const invalidPrefixes = new Set(["07", "08", "09", "17", "18", "19", "28", "29", "49", "69", "70", "78", "79", "89"]);
  const prefix = normalized.slice(0, 2);
  if (invalidPrefixes.has(prefix)) {
    return fail("ein", normalized, `No EIN is issued with the prefix ${prefix}.`, { prefix });
  }
  return { kind: "ein", ok: true, normalized, confidence: "format", issues: [], facts: { prefix } };
}

/** D-U-N-S: nine digits. D&B withdrew the check digit, so format is all there is. */
export function validateDuns(input: string): IdentifierResult {
  const normalized = input.replace(/[^0-9]/g, "");
  if (normalized.length !== 9) {
    return fail("duns", normalized, `A D-U-N-S number has nine digits; this has ${normalized.length}.`);
  }
  return { kind: "duns", ok: true, normalized, confidence: "format", issues: [], facts: {} };
}

// ---------------------------------------------------------------------------------------------------------------------
// Dispatch and corroboration
// ---------------------------------------------------------------------------------------------------------------------

const VALIDATORS: Record<Exclude<IdentifierKind, "bank_account" | "vat_eu">, (input: string) => IdentifierResult> = {
  gstin: validateGstin,
  pan: validatePan,
  tan: validateTan,
  cin: validateCin,
  iec: validateIec,
  udyam: validateUdyam,
  ifsc: validateIfsc,
  lei: validateLei,
  ein: validateEin,
  duns: validateDuns,
};

export function validateIdentifier(kind: IdentifierKind, value: string, context?: { ifsc?: string }): IdentifierResult {
  if (kind === "bank_account") return validateBankAccount(value, context?.ifsc);
  if (kind === "vat_eu") {
    const normalized = normalizeIdentifier(value);
    return /^[A-Z]{2}[A-Z0-9]{2,13}$/.test(normalized)
      ? { kind, ok: true, normalized, confidence: "format", issues: [], facts: { country: normalized.slice(0, 2) } }
      : fail(kind, normalized, "An EU VAT number starts with a two-letter country code.");
  }
  return VALIDATORS[kind](value);
}

export interface CrossCheckFinding {
  severity: "error" | "warning" | "info";
  message: string;
}

export interface CounterpartyIdentifiers {
  gstin?: string;
  pan?: string;
  tan?: string;
  cin?: string;
  iec?: string;
  udyam?: string;
  lei?: string;
  ein?: string;
  duns?: string;
  bankAccount?: string;
  ifsc?: string;
}

export interface CrossCheckReport {
  results: IdentifierResult[];
  findings: CrossCheckFinding[];
  /** False when any identifier is invalid or two of them contradict each other. */
  consistent: boolean;
}

/**
 * Validate everything supplied, then check the documents against one another.
 *
 * The corroboration is the point. Indian identifiers interlock by design — a GSTIN carries its
 * holder's PAN, and so does a CIN — so a counterparty who hands over a GSTIN and a PAN that do not
 * agree has either mistyped one or sent somebody else's document. Neither number need be malformed
 * for that to be true, which is exactly why format checks alone miss it.
 */
export function crossCheckIdentifiers(input: CounterpartyIdentifiers): CrossCheckReport {
  const results: IdentifierResult[] = [];
  const findings: CrossCheckFinding[] = [];

  const check = (kind: IdentifierKind, value: string | undefined, context?: { ifsc?: string }) => {
    if (value === undefined || value.trim() === "") return undefined;
    const result = validateIdentifier(kind, value, context);
    results.push(result);
    if (!result.ok) findings.push({ severity: "error", message: `${kind.toUpperCase()}: ${result.issues[0]}` });
    return result;
  };

  const gstin = check("gstin", input.gstin);
  const pan = check("pan", input.pan);
  const cin = check("cin", input.cin);
  const iec = check("iec", input.iec);
  check("tan", input.tan);
  check("udyam", input.udyam);
  check("lei", input.lei);
  check("ein", input.ein);
  check("duns", input.duns);
  const ifsc = check("ifsc", input.ifsc);
  check("bank_account", input.bankAccount, { ifsc: input.ifsc });

  // GSTIN embeds the PAN at positions 3-12.
  if (gstin?.ok === true && pan?.ok === true && gstin.facts.embeddedPan !== pan.normalized) {
    findings.push({
      severity: "error",
      message: `The GSTIN contains PAN ${gstin.facts.embeddedPan}, but the PAN supplied is ${pan.normalized}. These are different holders.`,
    });
  }

  // CIN embeds the PAN's registration number only indirectly, but IEC is the PAN outright.
  if (iec?.ok === true && pan?.ok === true && iec.normalized !== pan.normalized) {
    findings.push({
      severity: "error",
      message: `The IEC (${iec.normalized}) should be the holder's PAN (${pan.normalized}).`,
    });
  }

  if (gstin?.ok === true && cin?.ok === true && gstin.facts.stateCode !== undefined) {
    findings.push({
      severity: "info",
      message: `GSTIN is registered in ${gstin.facts.state}; the CIN was incorporated in state ${cin.facts.stateCode} in ${cin.facts.yearOfIncorporation}.`,
    });
  }

  if (input.bankAccount !== undefined && input.ifsc === undefined) {
    findings.push({
      severity: "warning",
      message: "A bank account without an IFSC cannot be routed or checked. Collect both.",
    });
  }

  if (results.some((result) => result.ok) && ifsc?.ok === true && input.bankAccount !== undefined) {
    findings.push({
      severity: "warning",
      message:
        "Account details are structurally plausible only. Nothing here proves the account belongs to this counterparty — a penny-drop does.",
    });
  }

  return {
    results,
    findings,
    consistent: results.every((result) => result.ok) && !findings.some((finding) => finding.severity === "error"),
  };
}
