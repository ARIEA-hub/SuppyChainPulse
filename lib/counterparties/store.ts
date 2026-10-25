/**
 * Creating and reading counterparties, their statutory identifiers and their places.
 *
 * The validation that matters already lives in `lib/identity/identifiers.ts` as pure functions, so
 * the browser and the server run exactly the same checks — the form gives immediate feedback as
 * somebody types, and the server repeats it rather than trusting what arrived. A client-side check
 * is a courtesy to the typist; it is never the record.
 *
 * Every write records who made it. Statutory numbers and site coordinates are the sort of thing
 * that gets quietly wrong and stays wrong for years, so the identifier log is append-only and keeps
 * the cross-check findings beside the values that produced them.
 */
import type { Pool, PoolClient } from "pg";
import {
  crossCheckIdentifiers,
  type CounterpartyIdentifiers,
  type CrossCheckReport,
  type IdentifierKind,
} from "@/lib/identity/identifiers";
import type { LocationSource } from "@/lib/geo/geocoding";
import { normalizeEmail } from "@/lib/outreach/compliance";
import {
  createIdentifierCrypto,
  EncryptionNotConfiguredError,
  maskIdentifier,
  redactFacts,
  redactIdentifiers as redactIdentifiersIn,
} from "@/lib/security/secrets";

export type CounterpartyRole = "supplier" | "customer" | "logistics" | "own_facility" | "other";
export type PlaceKind = "factory" | "warehouse" | "office" | "registered_office" | "port" | "site" | "other";

export interface CreateCounterpartyInput {
  legalName: string;
  tradingName?: string;
  countryCode: string;
  role: CounterpartyRole;
  /** Who to write to, and under what name. Without an address nothing can ever be sent here. */
  contactName?: string;
  contactEmail?: string;
  identifiers: CounterpartyIdentifiers;
  place?: {
    label: string;
    kind: PlaceKind;
    addressLine1?: string;
    addressLine2?: string;
    locality?: string;
    district?: string;
    region?: string;
    postalCode?: string;
    countryCode: string;
    formattedAddress?: string;
    latitude?: number;
    longitude?: number;
    locationSource: LocationSource;
    geocoder?: string;
    geocoderPlaceId?: string;
    accuracyMetres?: number | null;
    /** Set when the person entering it has seen the site or checked the pin. */
    confirmed?: boolean;
  };
  recordedBy: string;
}

export interface CreateCounterpartyResult {
  counterpartyId: string;
  placeId: string | null;
  crossCheck: CrossCheckReport;
}

const IDENTIFIER_FIELDS: Array<[IdentifierKind, keyof CounterpartyIdentifiers]> = [
  ["gstin", "gstin"],
  ["pan", "pan"],
  ["tan", "tan"],
  ["cin", "cin"],
  ["iec", "iec"],
  ["udyam", "udyam"],
  ["ifsc", "ifsc"],
  ["bank_account", "bankAccount"],
  ["lei", "lei"],
  ["ein", "ein"],
  ["duns", "duns"],
];

export class IdentifierConflictError extends Error {
  constructor(public readonly kind: string) {
    // Deliberately does not echo the value. This message reaches an unauthenticated-ish surface —
    // logs, monitoring, a support screenshot — and repeating the number would disclose another
    // counterparty's registration to whoever triggered the collision.
    super(
      `This ${kind.toUpperCase()} is already recorded against another counterparty. That is either a duplicate ` +
        `record or two parties claiming the same registration — resolve it before continuing.`,
    );
    this.name = "IdentifierConflictError";
  }
}

/**
 * Create a counterparty with its identifiers and, optionally, its first place.
 *
 * One transaction: a counterparty whose identifiers failed to write would be worse than no record,
 * because it would look checked. Blocking contradictions are stored rather than rejected — the
 * operator is shown them and decides — but a number already held by somebody else is refused
 * outright, since that is a collision no amount of judgement resolves.
 */
export async function createCounterparty(
  pool: Pool,
  input: CreateCounterpartyInput,
): Promise<CreateCounterpartyResult> {
  const crossCheck = crossCheckIdentifiers(input.identifiers);
  // Fail closed: without a key, statutory numbers are not stored at all rather than stored in clear.
  const crypto = createIdentifierCrypto();
  const client: PoolClient = await pool.connect();

  try {
    await client.query("BEGIN");

    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO counterparties (legal_name, trading_name, country_code, role, contact_name, contact_email)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        input.legalName.trim(),
        input.tradingName?.trim() || null,
        input.countryCode.toUpperCase(),
        input.role,
        input.contactName?.trim() || null,
        // Normalised here because the column's CHECK insists on it: a stored address that differs
        // only in case would miss every join against the suppression and token tables.
        normalizeEmail(input.contactEmail ?? "") || null,
      ],
    );
    const counterpartyId = rows[0].id;

    for (const [kind, field] of IDENTIFIER_FIELDS) {
      const raw = input.identifiers[field];
      if (raw === undefined || raw.trim() === "") continue;
      const result = crossCheck.results.find((entry) => entry.kind === kind);
      if (result === undefined) continue;

      try {
        await client.query(
          `INSERT INTO counterparty_identifiers
             (counterparty_id, kind, value_encrypted, value_fingerprint, value_masked, confidence,
              is_valid, facts, issues, recorded_by)
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::text[], $10)`,
          [
            counterpartyId,
            kind,
            crypto.encrypt(result.normalized),
            crypto.fingerprint(kind, result.normalized),
            maskIdentifier(kind, result.normalized),
            result.confidence,
            result.ok,
            // A GSTIN's facts contain the PAN embedded in it — the very part masking hides.
            JSON.stringify(redactFacts(result.facts)),
            result.issues,
            input.recordedBy,
          ],
        );
      } catch (error) {
        // The partial unique index catches the same registration held by two counterparties.
        if (typeof error === "object" && error !== null && (error as { code?: string }).code === "23505") {
          await client.query("ROLLBACK");
          throw new IdentifierConflictError(kind);
        }
        throw error;
      }

      await client.query(
        `INSERT INTO counterparty_identifier_checks
           (counterparty_id, kind, value_fingerprint, is_valid, confidence, issues, cross_check_findings, checked_by)
         VALUES ($1::uuid, $2, $3, $4, $5, $6::text[], $7::jsonb, $8)`,
        [
          counterpartyId,
          kind,
          // The log records that a check happened, not the number it was about.
          crypto.fingerprint(kind, result.normalized),
          result.ok,
          result.confidence,
          result.issues,
          JSON.stringify(crossCheck.findings.map((finding) => ({ ...finding, message: redactIdentifiersIn(finding.message) }))),
          input.recordedBy,
        ],
      );
    }

    let placeId: string | null = null;
    if (input.place !== undefined) {
      const place = input.place;
      const hasPoint = place.latitude !== undefined && place.longitude !== undefined;
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO places
           (counterparty_id, label, kind, address_line1, address_line2, locality, district, region,
            postal_code, country_code, formatted_address, location, location_source, geocoder,
            geocoder_place_id, accuracy_metres, confirmed_by, confirmed_at, is_primary, created_by)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                 CASE WHEN $12::boolean THEN ST_SetSRID(ST_MakePoint($13::float8, $14::float8), 4326)::geography END,
                 $15, $16, $17, $18::numeric,
                 -- Cast explicitly: the same parameter is both a value and a NULL test, which
                 -- Postgres cannot infer a type for on its own.
                 $19::text, CASE WHEN $19::text IS NULL THEN NULL ELSE clock_timestamp() END,
                 TRUE, $20)
         RETURNING id`,
        [
          counterpartyId,
          place.label.trim(),
          place.kind,
          place.addressLine1 ?? null,
          place.addressLine2 ?? null,
          place.locality ?? null,
          place.district ?? null,
          place.region ?? null,
          place.postalCode ?? null,
          place.countryCode.toUpperCase(),
          place.formattedAddress ?? null,
          hasPoint,
          place.longitude ?? 0,
          place.latitude ?? 0,
          hasPoint ? place.locationSource : "unresolved",
          place.geocoder ?? null,
          place.geocoderPlaceId ?? null,
          place.accuracyMetres ?? null,
          place.confirmed === true ? input.recordedBy : null,
          input.recordedBy,
        ],
      );
      placeId = inserted.rows[0].id;
    }

    await client.query("COMMIT");
    return { counterpartyId, placeId, crossCheck };
  } catch (error) {
    // A rollback already happened on the conflict path; a second one is harmless.
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface CounterpartySummary {
  id: string;
  legalName: string;
  tradingName: string | null;
  countryCode: string;
  role: CounterpartyRole;
  identifierCount: number;
  invalidIdentifierCount: number;
  /** Strongest check achieved across this counterparty's identifiers. */
  bestConfidence: "format" | "checksum" | "verified" | null;
  placeCount: number;
  deliverablePlaceCount: number;
  createdAt: Date;
}

export async function listCounterparties(pool: Pool, limit = 100): Promise<CounterpartySummary[]> {
  const { rows } = await pool.query<{
    id: string;
    legal_name: string;
    trading_name: string | null;
    country_code: string;
    role: CounterpartyRole;
    identifier_count: string;
    invalid_count: string;
    best_confidence: string | null;
    place_count: string;
    deliverable_count: string;
    created_at: Date;
  }>(
    `SELECT c.id, c.legal_name, c.trading_name, c.country_code, c.role, c.created_at,
            (SELECT count(*) FROM counterparty_identifiers i WHERE i.counterparty_id = c.id)::text AS identifier_count,
            (SELECT count(*) FROM counterparty_identifiers i WHERE i.counterparty_id = c.id AND NOT i.is_valid)::text AS invalid_count,
            -- Ranked deliberately: max() over text would order 'checksum' < 'format' < 'verified'
            -- alphabetically and report a verified check digit as mere format validity.
            (SELECT CASE max(CASE i.confidence WHEN 'verified' THEN 3 WHEN 'checksum' THEN 2 ELSE 1 END)
                      WHEN 3 THEN 'verified' WHEN 2 THEN 'checksum' ELSE 'format' END
               FROM counterparty_identifiers i WHERE i.counterparty_id = c.id AND i.is_valid) AS best_confidence,
            (SELECT count(*) FROM places p WHERE p.counterparty_id = c.id)::text AS place_count,
            (SELECT count(*) FROM places p WHERE p.counterparty_id = c.id AND place_is_deliverable(p))::text AS deliverable_count
       FROM counterparties c
      WHERE c.is_active
      ORDER BY c.created_at DESC
      LIMIT $1`,
    [limit],
  );

  return rows.map((row) => ({
    id: row.id,
    legalName: row.legal_name,
    tradingName: row.trading_name,
    countryCode: row.country_code,
    role: row.role,
    identifierCount: Number(row.identifier_count),
    invalidIdentifierCount: Number(row.invalid_count),
    // max() over text orders checksum < format < verified alphabetically, so map it deliberately.
    bestConfidence: rankConfidence(row.best_confidence),
    placeCount: Number(row.place_count),
    deliverablePlaceCount: Number(row.deliverable_count),
    createdAt: row.created_at,
  }));
}

function rankConfidence(value: string | null): CounterpartySummary["bestConfidence"] {
  if (value === null) return null;
  if (value === "verified") return "verified";
  if (value === "checksum") return "checksum";
  return "format";
}

export interface CounterpartyDetail extends CounterpartySummary {
  identifiers: Array<{
    kind: string;
    /** What a screen shows. The full value needs an audited reveal. */
    valueMasked: string;
    confidence: string;
    isValid: boolean;
    issues: string[];
    facts: Record<string, string>;
  }>;
  places: Array<{
    id: string;
    label: string;
    kind: string;
    formattedAddress: string | null;
    latitude: number | null;
    longitude: number | null;
    locationSource: string;
    accuracyMetres: number | null;
    confirmed: boolean;
    deliverable: boolean;
  }>;
}

export async function getCounterparty(pool: Pool, id: string): Promise<CounterpartyDetail | null> {
  const summaries = await pool.query<{ id: string }>("SELECT id FROM counterparties WHERE id = $1::uuid", [id]);
  if (summaries.rows.length === 0) return null;

  const [summary] = (await listCounterparties(pool, 1000)).filter((entry) => entry.id === id);
  const identifiers = await pool.query<{
    kind: string;
    value_masked: string;
    confidence: string;
    is_valid: boolean;
    issues: string[];
    facts: Record<string, string>;
  }>(
    // Masked only. Reading the full value goes through revealIdentifier, which records who and why.
    `SELECT kind, value_masked, confidence, is_valid, issues, facts
       FROM counterparty_identifiers WHERE counterparty_id = $1::uuid ORDER BY kind`,
    [id],
  );

  const places = await pool.query<{
    id: string;
    label: string;
    kind: string;
    formatted_address: string | null;
    latitude: number | null;
    longitude: number | null;
    location_source: string;
    accuracy_metres: string | null;
    confirmed: boolean;
    deliverable: boolean;
  }>(
    `SELECT id, label, kind, formatted_address,
            ST_Y(location::geometry) AS latitude, ST_X(location::geometry) AS longitude,
            location_source, accuracy_metres,
            confirmed_by IS NOT NULL AS confirmed, place_is_deliverable(places) AS deliverable
       FROM places WHERE counterparty_id = $1::uuid ORDER BY is_primary DESC, label`,
    [id],
  );

  return {
    ...summary,
    identifiers: identifiers.rows.map((row) => ({
      kind: row.kind,
      valueMasked: row.value_masked,
      confidence: row.confidence,
      isValid: row.is_valid,
      issues: row.issues,
      facts: row.facts,
    })),
    places: places.rows.map((row) => ({
      id: row.id,
      label: row.label,
      kind: row.kind,
      formattedAddress: row.formatted_address,
      latitude: row.latitude === null ? null : Number(row.latitude),
      longitude: row.longitude === null ? null : Number(row.longitude),
      locationSource: row.location_source,
      accuracyMetres: row.accuracy_metres === null ? null : Number(row.accuracy_metres),
      confirmed: row.confirmed,
      deliverable: row.deliverable,
    })),
  };
}

/**
 * Read one identifier back in full.
 *
 * Masking is the default everywhere else, so this is the single place a complete statutory number
 * leaves the database — and it writes an audit row first. The reason is required and stored, which
 * is what makes a pattern of reveals reviewable rather than merely logged.
 *
 * The audit row is written before the plaintext is returned: if recording who looked fails, nobody
 * looks.
 */
export async function revealIdentifier(
  pool: Pool,
  identifierId: string,
  revealedBy: string,
  reason: string,
): Promise<{ kind: string; value: string }> {
  if (revealedBy.trim() === "") throw new Error("A reveal must name who asked.");
  if (reason.trim() === "") throw new Error("A reveal must record why: an unexplained one cannot be reviewed.");

  const crypto = createIdentifierCrypto();
  const { rows } = await pool.query<{ kind: string; value_encrypted: string }>(
    "SELECT kind, value_encrypted FROM counterparty_identifiers WHERE id = $1::uuid",
    [identifierId],
  );
  if (rows.length === 0) throw new Error("No such identifier.");

  await pool.query(
    "INSERT INTO identifier_reveals (identifier_id, revealed_by, reason) VALUES ($1::uuid, $2, $3)",
    [identifierId, revealedBy, reason],
  );

  return { kind: rows[0].kind, value: crypto.decrypt(rows[0].value_encrypted) };
}

/** Find a counterparty by an identifier without ever querying on the plaintext. */
export async function findByIdentifier(
  pool: Pool,
  kind: string,
  value: string,
): Promise<Array<{ counterpartyId: string; legalName: string }>> {
  const crypto = createIdentifierCrypto();
  const { rows } = await pool.query<{ counterparty_id: string; legal_name: string }>(
    `SELECT i.counterparty_id, c.legal_name
       FROM counterparty_identifiers i
       JOIN counterparties c ON c.id = i.counterparty_id
      WHERE i.kind = $1 AND i.value_fingerprint = $2`,
    [kind, crypto.fingerprint(kind, value.toUpperCase().replace(/[^A-Z0-9]/g, ""))],
  );
  return rows.map((row) => ({ counterpartyId: row.counterparty_id, legalName: row.legal_name }));
}

export { EncryptionNotConfiguredError };
