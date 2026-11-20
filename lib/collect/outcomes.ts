/**
 * Recording what happened after (migration 0032). Collection only.
 *
 * There is deliberately no "nothing happened" outcome: no row means unknown. The database also
 * refuses a platform-credit outcome (shortage avoided, lead time met) unless the company confirmed it.
 */
import type { Pool } from "pg";

export const OUTCOMES = [
  "reply_positive", "reply_negative", "reply_neutral",
  "supplier_confirmed_capability", "supplier_quoted", "supplier_took_order",
  "shortage_avoided", "lead_time_met",
  "advice_found_wrong",
  "relevant", "not_relevant",
] as const;
export type Outcome = (typeof OUTCOMES)[number];

export type OutcomeSubject = "intimation" | "policy_candidate" | "policy" | "requirement";

export interface OutcomeInput {
  subjectType: OutcomeSubject;
  subjectId: string;
  outcome: Outcome;
  reason?: string;
  occurredOn?: string;
  recordedBy: string;
  source?: "person" | "automatic";
  /** True only when the company itself said so. Required for shortage_avoided and lead_time_met. */
  companyConfirmed?: boolean;
  /** The earlier event this one corrects. */
  supersedes?: string;
}

export async function recordOutcome(pool: Pool, input: OutcomeInput): Promise<string> {
  if (input.recordedBy.trim() === "") throw new Error("An outcome must name who recorded it.");
  const reason = input.reason?.trim() ? input.reason.trim() : null; // blank is none, never an empty string
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO outcome_events
       (subject_type, subject_id, outcome, reason, occurred_on, recorded_by, source, company_confirmed, supersedes_id)
     VALUES ($1::text, $2::uuid, $3::text, $4::text, $5::date, $6::text, $7::text, $8::boolean, $9::uuid)
     RETURNING id::text`,
    [input.subjectType, input.subjectId, input.outcome, reason, input.occurredOn ?? null, input.recordedBy.trim(), input.source ?? "person", input.companyConfirmed ?? false, input.supersedes ?? null],
  );
  return rows[0].id;
}

/** What is known about a subject, newest first, corrections applied. Empty means unknown, not "no". */
export async function outcomesFor(pool: Pool, subjectType: OutcomeSubject, subjectId: string): Promise<Array<{ id: string; outcome: Outcome; reason: string | null; recordedBy: string; companyConfirmed: boolean }>> {
  const { rows } = await pool.query<{ id: string; outcome: Outcome; reason: string | null; recorded_by: string; company_confirmed: boolean }>(
    `SELECT o.id::text, o.outcome, o.reason, o.recorded_by, o.company_confirmed
       FROM outcome_events o
      WHERE o.subject_type = $1::text AND o.subject_id = $2::uuid
        AND NOT EXISTS (SELECT 1 FROM outcome_events newer WHERE newer.supersedes_id = o.id)
      ORDER BY o.recorded_at DESC, o.id`,
    [subjectType, subjectId],
  );
  return rows.map((row) => ({ id: row.id, outcome: row.outcome, reason: row.reason, recordedBy: row.recorded_by, companyConfirmed: row.company_confirmed }));
}
