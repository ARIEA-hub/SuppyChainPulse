/**
 * Running the checks, and keeping the record of having run them.
 *
 * Two kinds of work with different costs, kept apart on purpose:
 *
 *   - the **database layer** is arithmetic over rows already in hand. It is cheap and deterministic,
 *     so it is recomputed whenever it is wanted and never trusted from a stored copy that might be
 *     weeks old.
 *   - the **register layer** is a network call to a government service. It runs when somebody asks,
 *     is written to the ledger with the time it was made, and is *shown with its age* wherever it is
 *     used, because "verified" means nothing without "when".
 *
 * A page that quietly re-fetched from two registers on every view would be slow, would fail whenever
 * a register had a bad hour, and would leave no record of what was found. Hence the split.
 */
import type { Pool, PoolClient } from "pg";
import {
  checkDraftClaims,
  checkPolicyAgainstRegister,
  type DraftFacts,
  type PolicyFacts,
  type RecordFacts,
} from "@/lib/research/claims";
import { RegisterUnavailable, type RegisterLookup } from "@/lib/research/registers";
import type { ClaimCheck, ClaimStatus } from "@/lib/research/types";

/** Anything that can run a query: a pool, or one connection inside a transaction. */
export type Queryable = Pick<Pool | PoolClient, "query">;

// -----------------------------------------------------------------------------------------------
// Evidence: what we hold about one requirement
// -----------------------------------------------------------------------------------------------

export interface RequirementEvidence {
  requirement: {
    id: string;
    label: string;
    quantityUnits: number | null;
    neededBy: string | null;
    createdBy: string;
    createdAt: string;
  };
  policy: (PolicyFacts & { policyCode: string; retrievedAt: string | null }) | null;
  /** Intimations still waiting to go: drafted or approved. Anything already sent is history. */
  drafts: DraftFacts[];
  suppliersAssessed: number;
}

export async function loadRequirementEvidence(pool: Queryable, requirementId: string): Promise<RequirementEvidence | null> {
  const { rows } = await pool.query<Record<string, string | number | null>>(
    `SELECT r.id, r.label, r.quantity_units, r.needed_by::text AS needed_by, r.created_by,
            to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created_on,
            p.id AS policy_id, p.policy_code, p.title AS policy_title, p.enforcement_date::text AS enforcement_date,
            p.published_on::text AS published_on, p.source_code, p.source_document_number, p.source_url,
            to_char(p.retrieved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS retrieved_at
       FROM requirements r
       LEFT JOIN regulatory_policies p ON p.id = r.regulatory_policy_id
      WHERE r.id = $1::uuid`,
    [requirementId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];

  const intimations = await pool.query<Record<string, unknown>>(
    `SELECT i.id, i.body, i.drafted_at, m.verdict, m.lead_time_weeks::text AS lead_time_weeks, m.gaps
       FROM requirement_matches m
       JOIN requirement_intimations i ON i.match_id = m.id
      WHERE m.requirement_id = $1::uuid AND i.status IN ('drafted', 'approved')
      ORDER BY i.drafted_at, i.id`,
    [requirementId],
  );
  const assessed = await pool.query<{ n: string }>(
    "SELECT count(*) AS n FROM requirement_matches WHERE requirement_id = $1::uuid AND verdict <> 'incapable'",
    [requirementId],
  );

  return {
    requirement: {
      id: row.id as string,
      label: row.label as string,
      quantityUnits: row.quantity_units === null ? null : Number(row.quantity_units),
      neededBy: row.needed_by as string | null,
      createdBy: row.created_by as string,
      createdAt: row.created_on as string,
    },
    policy:
      row.policy_id === null
        ? null
        : {
            policyId: row.policy_id as string,
            policyCode: row.policy_code as string,
            title: row.policy_title as string,
            enforcementDate: row.enforcement_date as string | null,
            publishedOn: row.published_on as string | null,
            sourceCode: row.source_code as string | null,
            documentNumber: row.source_document_number as string | null,
            sourceUrl: row.source_url as string | null,
            retrievedAt: row.retrieved_at as string | null,
          },
    drafts: intimations.rows.map((entry) => ({
      intimationId: entry.id as string,
      body: entry.body as string,
      draftedAt: entry.drafted_at as Date,
      verdict: entry.verdict as string,
      leadTimeWeeks: entry.lead_time_weeks === null ? null : Number(entry.lead_time_weeks),
      gaps: (entry.gaps as Array<{ label: string; adaptation?: string }>) ?? [],
    })),
    suppliersAssessed: Number(assessed.rows[0].n),
  };
}

// -----------------------------------------------------------------------------------------------
// The database layer, live
// -----------------------------------------------------------------------------------------------

export function databaseChecks(evidence: RequirementEvidence, asOf: Date): ClaimCheck[] {
  const records: RecordFacts = {
    asOf,
    requirement: { quantityUnits: evidence.requirement.quantityUnits, neededBy: evidence.requirement.neededBy },
    policy: evidence.policy === null ? null : { title: evidence.policy.title, enforcementDate: evidence.policy.enforcementDate },
  };
  return evidence.drafts.flatMap((draft) => checkDraftClaims(draft, records));
}

// -----------------------------------------------------------------------------------------------
// The ledger
// -----------------------------------------------------------------------------------------------

export interface StoredCheck extends ClaimCheck {
  id: string;
  checkedAt: string;
  checkedBy: string;
}

export async function recordChecks(pool: Pool, checks: readonly ClaimCheck[], checkedBy: string): Promise<number> {
  if (checkedBy.trim() === "") throw new Error("A check must name who ran it.");
  for (const check of checks) {
    await pool.query(
      `INSERT INTO claim_checks
         (subject_type, subject_id, claim_key, claim_text, claimed_value, found_value, layer, source_ref, status, detail, checked_by)
       VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        check.subjectType,
        check.subjectId,
        check.claimKey,
        check.claimText,
        check.claimedValue,
        check.foundValue,
        check.layer,
        check.sourceRef,
        check.status,
        check.detail,
        checkedBy,
      ],
    );
  }
  return checks.length;
}

/** The newest check of each kind for a subject. Older ones stay in the ledger and out of the way. */
export async function latestChecks(
  pool: Pool,
  subjectType: "intimation" | "policy",
  subjectId: string,
  layer: "database" | "register",
): Promise<StoredCheck[]> {
  const { rows } = await pool.query<Record<string, string | null>>(
    `SELECT DISTINCT ON (claim_key)
            id::text, subject_type, subject_id::text, claim_key, claim_text, claimed_value, found_value, layer,
            source_ref, status, detail, checked_by,
            to_char(checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS checked_at
       FROM claim_checks
      WHERE subject_type = $1 AND subject_id = $2::uuid AND layer = $3
      ORDER BY claim_key, checked_at DESC, id DESC`,
    [subjectType, subjectId, layer],
  );
  return rows.map((row) => ({
    id: row.id as string,
    subjectType: row.subject_type as "intimation" | "policy",
    subjectId: row.subject_id as string,
    claimKey: row.claim_key as string,
    claimText: row.claim_text as string,
    claimedValue: row.claimed_value,
    foundValue: row.found_value,
    layer: row.layer as "database" | "register",
    sourceRef: row.source_ref,
    status: row.status as ClaimStatus,
    detail: row.detail,
    checkedAt: row.checked_at as string,
    checkedBy: row.checked_by as string,
  }));
}

// -----------------------------------------------------------------------------------------------
// Verifying a requirement
// -----------------------------------------------------------------------------------------------

export interface VerifyDeps {
  lookup: RegisterLookup;
  checkedBy: string;
  now?: Date;
}

export interface VerifyResult {
  checks: ClaimCheck[];
  recorded: number;
}

/**
 * Run both layers for a requirement and write what was found to the ledger.
 *
 * A register that cannot be reached becomes a `could_not_check` — recorded, not raised — so one
 * register being down does not stop the database layer, and the failure is in the ledger rather
 * than lost. Any error other than a deliberate `RegisterUnavailable` is still treated as "could not
 * ask", because an unexpected failure is exactly the case that must never read as success.
 */
export async function verifyRequirement(pool: Pool, requirementId: string, deps: VerifyDeps): Promise<VerifyResult | null> {
  const evidence = await loadRequirementEvidence(pool, requirementId);
  if (evidence === null) return null;
  const asOf = deps.now ?? new Date();

  const checks: ClaimCheck[] = [...databaseChecks(evidence, asOf)];

  if (evidence.policy !== null) {
    const policy = evidence.policy;
    let outcome: Parameters<typeof checkPolicyAgainstRegister>[1];
    if (policy.sourceCode === null || policy.documentNumber === null) {
      outcome = { unavailable: "no issuing document recorded" }; // ignored: checkPolicyAgainstRegister reports provenance first
    } else {
      const source = await pool.query<{ api_base: string | null }>("SELECT api_base FROM regulatory_sources WHERE code = $1", [policy.sourceCode]);
      try {
        const record = await deps.lookup({
          sourceCode: policy.sourceCode,
          documentNumber: policy.documentNumber,
          publishedOn: policy.publishedOn,
          apiBase: source.rows[0]?.api_base ?? null,
        });
        outcome = { record };
      } catch (error) {
        outcome = {
          unavailable: error instanceof RegisterUnavailable ? error.message : `Unexpected failure: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    checks.push(...checkPolicyAgainstRegister(policy, outcome));
  }

  const recorded = await recordChecks(pool, checks, deps.checkedBy);
  return { checks, recorded };
}
