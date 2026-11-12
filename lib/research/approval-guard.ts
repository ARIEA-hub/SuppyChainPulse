/**
 * Would approving this intimation put a claim in front of a supplier that our own records contradict?
 *
 * Computed live, from the rows as they stand now, never from a stored result: a stored check could be
 * weeks old, and the point of the guard is the state at the moment of approval. Database layer only.
 * It never contacts a register, so approving cannot be slowed or blocked by a government service
 * having a bad hour, and "the register is unreachable" can never be mistaken for "no conflict".
 *
 * Only `conflict` blocks. A stale claim (true when drafted) and an unverified one (nothing to check it
 * against) are shown in the brief but do not stop an approval: they are not contradictions, and a
 * guard that cried wolf on them would be overridden until the override meant nothing.
 */
import { databaseChecks, loadRequirementEvidence, type Queryable } from "@/lib/research/verify";
import type { ClaimCheck } from "@/lib/research/types";

const CLAIM_NAME: Record<string, string> = {
  rule_title: "the rule's title",
  effective_date: "the rule's effective date",
  quantity: "the quantity",
  deadline_date: "the needed-by date",
  deadline_weeks: "the time remaining",
  lead_time_weeks: "the lead time",
  capability_direct: "that the supplier already covers this",
  adaptation: "a suggested change",
};

export const claimName = (key: string): string => CLAIM_NAME[key] ?? key.replace(/_/g, " ");

/** The conflicts in this one intimation's own text. Empty when there are none, or no such draft. */
export async function findConflicts(db: Queryable, intimationId: string, asOf: Date = new Date()): Promise<ClaimCheck[]> {
  const owner = await db.query<{ requirement_id: string }>(
    `SELECT m.requirement_id::text AS requirement_id
       FROM requirement_intimations i JOIN requirement_matches m ON m.id = i.match_id
      WHERE i.id = $1::uuid`,
    [intimationId],
  );
  if (owner.rows.length === 0) return [];
  const evidence = await loadRequirementEvidence(db, owner.rows[0].requirement_id);
  if (evidence === null) return [];
  return databaseChecks(evidence, asOf).filter((check) => check.subjectId === intimationId && check.status === "conflict");
}

/** One sentence per conflict, naming the claim and what the record says. */
export function describeConflicts(conflicts: readonly ClaimCheck[]): string {
  return conflicts
    .map((check) => {
      const said = check.claimedValue ?? check.claimText;
      const record = check.foundValue === null ? "nothing" : `"${check.foundValue}"`;
      // The detail is added only when it says something the two values do not already say.
      const extra = check.detail && !check.detail.includes(said) ? ` (${check.detail})` : "";
      return `${claimName(check.claimKey)}: the draft says "${said}" but the record says ${record}${extra}`;
    })
    .join("; ");
}
