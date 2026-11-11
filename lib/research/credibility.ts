/**
 * How far a source should be trusted, and why.
 *
 * **This is a checklist, not a probability.** There is no honest way to say a source is 0.83
 * credible, and a number would invite exactly the false precision this module exists to avoid. What
 * can be said is which of six questions have a good answer, on what evidence, and which have no
 * evidence yet. The rating is a summary of that, and the reasons are what matter.
 *
 * Two things it does not claim, and the first matters more:
 *
 *   - **Credible is not correct.** An official journal is the best available source and still
 *     publishes corrections; the Federal Register's own API carries a `corrections` list. A claim is
 *     therefore never verified by its source's rating — it is checked against the record separately
 *     (`claims.ts`), and a rating only says how much weight a *check that could not be made* deserves.
 *   - **Unrated is a rating.** A source with no stated authority is `unrated`, not `low`: nobody
 *     knows who stands behind it, which is different from knowing that nobody does.
 *
 * The track-record criterion is the one that learns. It is read from the claim-check ledger: the
 * share of a source's documents later found to differ from what was stored. A source that keeps
 * being corrected earns a worse rating from its own history, with no one having to decide it.
 */
import type { Pool } from "pg";

export type Outcome = "met" | "partly" | "not_met" | "no_evidence";
export type Rating = "high" | "medium" | "low" | "unrated";
export type AuthorityKind = "official_journal" | "official_republisher" | "third_party" | "unattributed";

export interface Criterion {
  id: "authority" | "traceability" | "verifiability" | "track_record" | "currency" | "licence";
  question: string;
  outcome: Outcome;
  /** What the outcome rests on, in words a reader can check. */
  evidence: string;
}

export interface SourceFacts {
  code: string;
  name: string;
  authorityKind: AuthorityKind;
  hasMachineInterface: boolean;
  enabled: boolean;
  licenceNote: string | null;
  /** Days since the last successful poll; null if never polled or not pollable. */
  lastSuccessAgeDays: number | null;
  policies: number;
  /** Policies carrying document number, URL, publication date and retrieval time. */
  policiesWithFullProvenance: number;
  /** Register-layer checks of this source's policies. Conflicts include stale. */
  verifiedChecks: number;
  conflictChecks: number;
}

export interface SourceAssessment {
  code: string;
  name: string;
  rating: Rating;
  criteria: Criterion[];
  /** One sentence: the rating and what it hangs on. */
  summary: string;
}

/** Below this many checks a track record says nothing, so the criterion reports no evidence. */
export const MIN_CHECKS_FOR_TRACK_RECORD = 5;

const AUTHORITY: Record<AuthorityKind, { outcome: Outcome; evidence: string }> = {
  official_journal: { outcome: "met", evidence: "the issuing government's own journal of record" },
  official_republisher: { outcome: "partly", evidence: "government-run, but republishing text issued elsewhere" },
  third_party: { outcome: "not_met", evidence: "a third party, not the issuing body" },
  unattributed: { outcome: "no_evidence", evidence: "nobody has recorded who stands behind it" },
};

export function assessSource(facts: SourceFacts): SourceAssessment {
  const authority = AUTHORITY[facts.authorityKind];

  const traceShare = facts.policies === 0 ? null : facts.policiesWithFullProvenance / facts.policies;
  const checks = facts.verifiedChecks + facts.conflictChecks;
  const conflictShare = checks === 0 ? null : facts.conflictChecks / checks;

  const criteria: Criterion[] = [
    {
      id: "authority",
      question: "Is it the issuing body's own publication?",
      outcome: authority.outcome,
      evidence: authority.evidence,
    },
    {
      id: "traceability",
      question: "Can each item be traced to a document, a date and a retrieval time?",
      outcome:
        traceShare === null ? "no_evidence" : traceShare === 1 ? "met" : traceShare >= 0.5 ? "partly" : "not_met",
      evidence:
        traceShare === null
          ? "no rule has been taken from it yet"
          : `${facts.policiesWithFullProvenance} of ${facts.policies} rule(s) carry full provenance`,
    },
    {
      id: "verifiability",
      question: "Can what we hold be re-checked against it automatically?",
      outcome: facts.hasMachineInterface ? "met" : "not_met",
      evidence: facts.hasMachineInterface
        ? "it has a machine interface, so a stored rule can be re-fetched and compared"
        : "entered by hand: it cannot be re-checked without a person",
    },
    {
      id: "track_record",
      question: "Have its documents held up when re-checked?",
      outcome:
        conflictShare === null || checks < MIN_CHECKS_FOR_TRACK_RECORD
          ? "no_evidence"
          : conflictShare <= 0.05
            ? "met"
            : conflictShare <= 0.2
              ? "partly"
              : "not_met",
      evidence:
        checks < MIN_CHECKS_FOR_TRACK_RECORD
          ? `only ${checks} re-check(s) so far; ${MIN_CHECKS_FOR_TRACK_RECORD} are needed before this says anything`
          : `${facts.conflictChecks} of ${checks} re-checks found a difference`,
    },
    {
      id: "currency",
      question: "Is it being read regularly?",
      outcome:
        facts.lastSuccessAgeDays === null
          ? "no_evidence"
          : facts.lastSuccessAgeDays <= 3
            ? "met"
            : facts.lastSuccessAgeDays <= 14
              ? "partly"
              : "not_met",
      evidence:
        facts.lastSuccessAgeDays === null
          ? "never polled, or not pollable"
          : `last read successfully ${facts.lastSuccessAgeDays.toFixed(1)} days ago`,
    },
    {
      id: "licence",
      question: "Are the terms of reuse recorded?",
      outcome: facts.licenceNote !== null && facts.licenceNote.trim() !== "" ? "met" : "not_met",
      evidence: facts.licenceNote !== null && facts.licenceNote.trim() !== "" ? "licence recorded" : "no licence note",
    },
  ];

  const by = (id: Criterion["id"]): Outcome => criteria.find((criterion) => criterion.id === id)?.outcome ?? "no_evidence";

  let rating: Rating;
  if (facts.authorityKind === "unattributed") {
    rating = "unrated";
  } else if (
    by("authority") === "not_met" ||
    by("track_record") === "not_met" ||
    by("traceability") === "not_met" ||
    by("currency") === "not_met"
  ) {
    rating = "low";
  } else if (by("authority") === "met" && by("traceability") === "met" && by("verifiability") === "met") {
    rating = "high";
  } else {
    rating = "medium";
  }

  const open = criteria.filter((criterion) => criterion.outcome === "no_evidence").map((criterion) => criterion.id);
  const summary =
    rating === "unrated"
      ? `${facts.name}: unrated, because nobody has recorded who stands behind it.`
      : `${facts.name}: ${rating}. ${authority.evidence.charAt(0).toUpperCase()}${authority.evidence.slice(1)}` +
        `${open.length > 0 ? `; still no evidence on ${open.join(", ").replace(/_/g, " ")}` : ""}.`;

  return { code: facts.code, name: facts.name, rating, criteria, summary };
}

/** Facts for every registered source, read from the registry, the policies and the check ledger. */
export async function loadSourceFacts(pool: Pool): Promise<SourceFacts[]> {
  const { rows } = await pool.query<Record<string, string | boolean | null>>(
    `SELECT s.code, s.name, s.authority_kind, (s.api_base IS NOT NULL) AS has_api, s.enabled, s.licence_note,
            -- The later of a manual poll and a scheduled job's success: the same signal the health
            -- check uses, so the two cannot disagree about whether a source is being read.
            CASE WHEN greatest(s.last_polled_at, h.last_success_at) IS NULL THEN NULL
                 ELSE round((extract(epoch FROM clock_timestamp() - greatest(s.last_polled_at, h.last_success_at)) / 86400.0)::numeric, 1)::text END AS age_days,
            (SELECT count(*) FROM regulatory_policies p WHERE p.source_code = s.code)::text AS policies,
            (SELECT count(*) FROM regulatory_policies p
              WHERE p.source_code = s.code AND p.source_document_number IS NOT NULL AND p.source_url IS NOT NULL
                AND p.published_on IS NOT NULL AND p.retrieved_at IS NOT NULL)::text AS full_provenance,
            (SELECT count(*) FROM claim_checks c JOIN regulatory_policies p ON p.id = c.subject_id
              WHERE c.subject_type = 'policy' AND c.layer = 'register' AND p.source_code = s.code
                AND c.status = 'verified')::text AS verified_checks,
            (SELECT count(*) FROM claim_checks c JOIN regulatory_policies p ON p.id = c.subject_id
              WHERE c.subject_type = 'policy' AND c.layer = 'register' AND p.source_code = s.code
                AND c.status IN ('conflict', 'stale'))::text AS conflict_checks
       FROM regulatory_sources s
       LEFT JOIN job_heartbeats h ON h.job_name = 'poll:' || s.code
      ORDER BY s.code`,
  );
  return rows.map((row) => ({
    code: row.code as string,
    name: row.name as string,
    authorityKind: row.authority_kind as AuthorityKind,
    hasMachineInterface: row.has_api as boolean,
    enabled: row.enabled as boolean,
    licenceNote: row.licence_note as string | null,
    lastSuccessAgeDays: row.age_days === null ? null : Number(row.age_days),
    policies: Number(row.policies),
    policiesWithFullProvenance: Number(row.full_provenance),
    verifiedChecks: Number(row.verified_checks),
    conflictChecks: Number(row.conflict_checks),
  }));
}
