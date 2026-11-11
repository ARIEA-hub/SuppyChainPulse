/**
 * The vocabulary of checking a claim.
 *
 * Five outcomes, and the distinctions between them are the point:
 *
 *   verified         the claim and the record agree
 *   conflict         they disagree
 *   stale            they agreed once and no longer do — a relative claim ("within 23 weeks") that was
 *                    true on the day it was written. Its own status because the remedy differs: a
 *                    conflict means somebody is wrong, stale means somebody must re-draft.
 *   unverified       there is nothing independent to check it against. Not a failure and not a pass.
 *   could_not_check  the check itself failed. Never the same as passing, and never folded into it.
 */
export type ClaimStatus = "verified" | "conflict" | "stale" | "unverified" | "could_not_check";

/**
 * Which record a claim was checked against.
 *
 *   database   our own records: does the text agree with what we hold?
 *   register   the issuing body: is what we hold actually true?
 *
 * Both are needed. A draft can agree perfectly with a database row that is itself wrong, and a
 * check that stops at the first layer reports success for exactly that case.
 */
export type ClaimLayer = "database" | "register";

export interface ClaimCheck {
  subjectType: "intimation" | "policy";
  subjectId: string;
  /** A stable name for the kind of claim, e.g. `effective_date`. */
  claimKey: string;
  claimText: string;
  claimedValue: string | null;
  foundValue: string | null;
  layer: ClaimLayer;
  /** A URL or `table.column`: where `foundValue` came from. */
  sourceRef: string | null;
  status: ClaimStatus;
  detail: string | null;
}

/** Worst first, so a group of checks can be summarised by its worst member. */
export const STATUS_SEVERITY: Record<ClaimStatus, number> = {
  conflict: 5,
  stale: 4,
  could_not_check: 3,
  unverified: 2,
  verified: 1,
};

export function worstStatus(statuses: readonly ClaimStatus[]): ClaimStatus {
  return statuses.reduce<ClaimStatus>(
    (worst, status) => (STATUS_SEVERITY[status] > STATUS_SEVERITY[worst] ? status : worst),
    "verified",
  );
}

/** Whitespace, case and compatibility forms folded, so "Section  111" and "section 111" agree. */
export function normalizeText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}
