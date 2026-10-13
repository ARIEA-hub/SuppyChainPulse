/**
 * Recording and reading prior consent to receive commercial email (migration 0007).
 *
 * Needed before the FIRST message to a recipient in a country that requires it — Canada (CASL
 * s. 6(1)(a)) and Australia (Spam Act 2003 s. 16) are seeded; add a row to
 * `consent_required_countries` for any other. The US is not listed: CAN-SPAM is an opt-out regime,
 * and listing it would block all US outreach.
 *
 * Expiry follows the basis, because CASL time-limits two of them (s. 10(10)):
 *   - express, conspicuous publication, disclosure -> no automatic expiry;
 *   - existing business relationship -> 2 years from the transaction;
 *   - inquiry -> 6 months from the inquiry.
 * `consentExpiry` computes those, and the database refuses a time-limited basis with no expiry.
 *
 * An unsubscribe withdraws consent as well as suppressing the address (trigger in 0007), so the two
 * can never disagree.
 */
import type { Pool, PoolClient } from "pg";
import { normalizeEmail } from "@/lib/outreach/compliance";

export type ConsentBasis =
  | "express"
  | "implied_conspicuous_publication"
  | "implied_disclosure"
  | "implied_business_relationship"
  | "implied_inquiry";

/** CASL s. 10(10): 2 years from the transaction, 6 months from an inquiry. */
export const CONSENT_WINDOW_DAYS: Partial<Record<ConsentBasis, number>> = {
  implied_business_relationship: 730,
  implied_inquiry: 183,
};

export function consentExpiry(basis: ConsentBasis, effectiveFrom: Date): Date | null {
  const days = CONSENT_WINDOW_DAYS[basis];
  if (days === undefined) return null;
  return new Date(effectiveFrom.getTime() + days * 24 * 60 * 60 * 1000);
}

export interface ConsentInput {
  email: string;
  basis: ConsentBasis;
  /** Where it came from: 'web_form', 'import:<dataset>', 'crm', 'contract'. */
  source: string;
  /** What would be shown to a regulator: the URL the address was published at, a form id, a contract reference. */
  evidence: string;
  contractorId?: string | null;
  /** When the consent arose — the publication date, the transaction date, the inquiry date. */
  effectiveFrom?: Date;
  note?: string;
}

type Queryable = Pick<Pool | PoolClient, "query">;

/**
 * Record one consent. `effectiveFrom` should be the date the consent actually arose, not the import
 * date: an existing business relationship expires two years from the transaction, not from today.
 */
export async function recordConsent(db: Queryable, input: ConsentInput): Promise<string> {
  const effectiveFrom = input.effectiveFrom ?? new Date();
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO consent_records
       (email_normalized, contractor_id, basis, source, evidence, effective_from, expires_at, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [
      normalizeEmail(input.email),
      input.contractorId ?? null,
      input.basis,
      input.source,
      input.evidence,
      effectiveFrom,
      consentExpiry(input.basis, effectiveFrom),
      input.note ?? null,
    ],
  );
  return rows[0].id;
}

/** Withdraw every active consent for an address. Unsubscribing does this on its own (0007 trigger). */
export async function withdrawConsent(db: Queryable, email: string): Promise<number> {
  const { rowCount } = await db.query(
    "UPDATE consent_records SET withdrawn_at = clock_timestamp() WHERE email_normalized = $1 AND withdrawn_at IS NULL",
    [normalizeEmail(email)],
  );
  return rowCount ?? 0;
}

export async function hasActiveConsent(db: Queryable, email: string): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>("SELECT has_active_consent($1) AS ok", [normalizeEmail(email)]);
  return rows[0].ok;
}

/** Whether this contractor may lawfully receive a first message (consent on file, or none required). */
export async function mayReceiveOutreach(db: Queryable, contractorId: string): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>("SELECT outreach_consent_satisfied($1) AS ok", [contractorId]);
  return rows[0].ok;
}
