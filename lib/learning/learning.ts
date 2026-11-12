/**
 * Learning from mistakes, and from decisions, without learning the wrong thing.
 *
 * Learning here means two disciplined things and nothing cleverer yet:
 *
 *   1. A **mistake log**: every entry carries a reason, a countermeasure and a guard. An entry with no
 *      guard is shown as open. The aim is that a mistake never *repeats* or *grows*, which needs a
 *      mechanism in the way, not a note.
 *
 *   2. A **label rule**: only a decision a person made, with a reason, counts as a label. The system's
 *      own automatic promotions are not labels. This is the single guardrail that stops personalisation
 *      from being trained on its own output.
 *
 * Personalisation itself is deliberately not built. `readiness` says how much labelled data exists
 * against what would be needed, so the decision to start is made on evidence. At the volume the system
 * has today the honest answer is "not yet", and the report says so.
 */
import type { Pool } from "pg";

export interface Mistake {
  id: string;
  area: string;
  whatHappened: string;
  reason: string;
  countermeasure: string;
  guard: string | null;
  status: "open" | "guarded";
  recordedBy: string;
  recordedAt: string;
}

export interface NewMistake {
  area: string;
  whatHappened: string;
  reason: string;
  countermeasure: string;
  guard?: string;
  recordedBy: string;
}

export async function recordMistake(pool: Pool, entry: NewMistake): Promise<string> {
  const guard = entry.guard?.trim() ? entry.guard.trim() : null;
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO mistake_log (area, what_happened, reason, countermeasure, guard, status, guarded_at, recorded_by)
     VALUES ($1, $2, $3, $4, $5::text, CASE WHEN $5::text IS NULL THEN 'open' ELSE 'guarded' END,
             CASE WHEN $5::text IS NULL THEN NULL ELSE clock_timestamp() END, $6)
     RETURNING id::text`,
    [entry.area, entry.whatHappened, entry.reason, entry.countermeasure, guard, entry.recordedBy],
  );
  return rows[0].id;
}

export async function guardMistake(pool: Pool, id: string, guard: string): Promise<void> {
  if (guard.trim() === "") throw new Error("A guard must name the test or check that would catch a repeat.");
  const { rowCount } = await pool.query(
    "UPDATE mistake_log SET guard = $2, status = 'guarded', guarded_at = clock_timestamp() WHERE id = $1::uuid AND status = 'open'",
    [id, guard.trim()],
  );
  if (rowCount === 0) throw new Error("No open mistake with that id.");
}

export async function listMistakes(pool: Pool, status?: "open" | "guarded"): Promise<Mistake[]> {
  const { rows } = await pool.query<Record<string, string | null>>(
    `SELECT id::text, area, what_happened, reason, countermeasure, guard, status, recorded_by,
            to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS recorded_at
       FROM mistake_log WHERE ($1::text IS NULL OR status = $1::text) ORDER BY recorded_at DESC, id`,
    [status ?? null],
  );
  return rows.map((row) => ({
    id: row.id as string,
    area: row.area as string,
    whatHappened: row.what_happened as string,
    reason: row.reason as string,
    countermeasure: row.countermeasure as string,
    guard: row.guard,
    status: row.status as "open" | "guarded",
    recordedBy: row.recorded_by as string,
    recordedAt: row.recorded_at as string,
  }));
}

// -----------------------------------------------------------------------------------------------
// Labels
// -----------------------------------------------------------------------------------------------

export interface HumanDecision {
  decisionKind: string;
  subjectId: string;
  label: string;
  reason: string | null;
  decidedAt: string | null;
  automated: boolean;
}

export type Eligibility = { eligible: true } | { eligible: false; why: "automated" | "no_reason" };

/**
 * Whether a decision may be used as a label. Automated decisions never are. A decision with no reason
 * is not either: the label alone ("rejected") cannot say what to learn, and a mislabel with no reason
 * cannot be audited later. An approval carries no reason by design today, so approvals count only
 * where a reason was written; this is stated in the readiness report, not hidden.
 */
export function eligibility(decision: HumanDecision): Eligibility {
  if (decision.automated) return { eligible: false, why: "automated" };
  if (decision.reason === null || decision.reason.trim() === "") return { eligible: false, why: "no_reason" };
  return { eligible: true };
}

export async function loadDecisions(pool: Pool): Promise<HumanDecision[]> {
  const { rows } = await pool.query<Record<string, string | boolean | null>>(
    `SELECT decision_kind, subject_id::text, label, reason,
            to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS decided_at, automated
       FROM human_decisions ORDER BY decision_kind, decided_at NULLS LAST, subject_id`,
  );
  return rows.map((row) => ({
    decisionKind: row.decision_kind as string,
    subjectId: row.subject_id as string,
    label: row.label as string,
    reason: row.reason as string | null,
    decidedAt: row.decided_at as string | null,
    automated: row.automated as boolean,
  }));
}

/** Labelled decisions needed, per kind and label, before a personal prior is worth estimating. */
export const MIN_LABELS_PER_CLASS = 50;

export interface KindReadiness {
  decisionKind: string;
  total: number;
  automated: number;
  noReason: number;
  eligible: number;
  eligibleByLabel: Record<string, number>;
  ready: boolean;
  /** What stands between this and ready, in words. */
  blockers: string[];
}

export function readiness(decisions: readonly HumanDecision[]): KindReadiness[] {
  const kinds = [...new Set(decisions.map((decision) => decision.decisionKind))].sort();
  return kinds.map((decisionKind) => {
    const own = decisions.filter((decision) => decision.decisionKind === decisionKind);
    const verdicts = own.map((decision) => ({ decision, result: eligibility(decision) }));
    const eligible = verdicts.filter((entry) => entry.result.eligible).map((entry) => entry.decision);
    const eligibleByLabel: Record<string, number> = {};
    for (const decision of eligible) eligibleByLabel[decision.label] = (eligibleByLabel[decision.label] ?? 0) + 1;

    const labels = [...new Set(own.map((decision) => decision.label))];
    const blockers: string[] = [];
    for (const label of labels) {
      const count = eligibleByLabel[label] ?? 0;
      if (count < MIN_LABELS_PER_CLASS) blockers.push(`"${label}": ${count} labelled with a reason, ${MIN_LABELS_PER_CLASS} needed`);
    }
    if (labels.length < 2) blockers.push("only one outcome has ever occurred, so nothing can be told apart");

    return {
      decisionKind,
      total: own.length,
      automated: verdicts.filter((entry) => !entry.result.eligible && entry.result.why === "automated").length,
      noReason: verdicts.filter((entry) => !entry.result.eligible && entry.result.why === "no_reason").length,
      eligible: eligible.length,
      eligibleByLabel,
      ready: blockers.length === 0,
      blockers,
    };
  });
}
