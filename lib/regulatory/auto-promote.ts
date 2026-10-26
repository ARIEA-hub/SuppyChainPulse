/**
 * Promoting the rules that do not need a person.
 *
 * Four conditions, all required. Any one missing and the candidate stays in the queue exactly as
 * it did before this existed:
 *
 *   1. the source has `auto_promote` switched on;
 *   2. CFR triage put the document `in_scope`;
 *   3. the trade map matched its citation at `certain` confidence;
 *   4. the register itself stated an enforcement date.
 *
 * Condition 4 is the one that catches most of what gets through the others. A rule with no stated
 * effective date is not a rule this code can date, and an intimation quotes that date to a
 * supplier — so a guess here becomes a false statement in an email, which is the failure the whole
 * design is arranged around avoiding.
 *
 * Nothing here is hidden afterwards. Every auto-promotion is flagged on both the candidate and the
 * policy, carries the map version that chose its trades, and is listable.
 */
import type { Pool } from "pg";
import type { PolicyWriteDeps } from "@/lib/ingestion/policies";
import { consoleLogger, type Logger } from "@/lib/logger";
import { getSource, listCandidates, promoteCandidate, type Candidate } from "@/lib/regulatory/candidates";
import { detectStateScope } from "@/lib/regulatory/scope";
import { mapCitationsToTrades, TRADE_MAP_VERSION } from "@/lib/regulatory/trade-map";

export interface AutoPromoteItem {
  candidateId: string;
  documentNumber: string;
  title: string;
  outcome: "promoted" | "left_for_review";
  /** Trades the map chose, when it chose any. */
  trades: string[];
  /** Why it was promoted, or why it was not. */
  reason: string;
  policyId: string | null;
}

export interface AutoPromoteResult {
  considered: number;
  promoted: number;
  leftForReview: number;
  items: AutoPromoteItem[];
}

export interface AutoPromoteOptions {
  sourceCode: string;
  limit?: number;
  /** Decide everything and report, then change nothing. */
  dryRun?: boolean;
  logger?: Logger;
}

/** The citations a candidate carries, read back from the row the poll stored. */
async function citationsFor(
  pool: Pool,
  candidateId: string,
): Promise<Array<{ title: string | null; part: string | null }>> {
  const { rows } = await pool.query<{ citations: Array<{ title: string | null; part: string | null }> }>(
    "SELECT citations FROM policy_candidates WHERE id = $1::uuid",
    [candidateId],
  );
  return rows[0]?.citations ?? [];
}

/**
 * Walk the pending queue for one source and promote what qualifies.
 *
 * Returns a line per candidate either way, because "why was this not promoted" is asked far more
 * often than "why was this promoted", and a run that only reported its successes would make the
 * queue look arbitrary.
 */
export async function autoPromotePending(
  pool: Pool,
  options: AutoPromoteOptions,
  deps: PolicyWriteDeps,
): Promise<AutoPromoteResult> {
  const logger = options.logger ?? consoleLogger;
  const source = await getSource(pool, options.sourceCode);
  if (source === null) throw new Error(`No registered source ${options.sourceCode}.`);
  if (!source.autoPromote) {
    throw new Error(
      `Source ${options.sourceCode} does not have auto_promote switched on. Turning it on is an ` +
        "operations decision: every rule it lets through reaches contractors without anyone reading it.",
    );
  }

  // Filtered by source in the query, not after: with two registers feeding one queue, taking the
  // newest hundred and then discarding the other source's would let a busy register starve a quiet
  // one of its automation run.
  const pending: Candidate[] = await listCandidates(pool, {
    status: "new",
    limit: options.limit ?? 100,
    reviewableOnly: true,
    sourceCode: options.sourceCode,
  });

  const result: AutoPromoteResult = { considered: 0, promoted: 0, leftForReview: 0, items: [] };

  for (const candidate of pending) {
    result.considered += 1;

    const record = (item: Omit<AutoPromoteItem, "candidateId" | "documentNumber" | "title">): void => {
      result.items.push({
        candidateId: candidate.id,
        documentNumber: candidate.documentNumber,
        title: candidate.title,
        ...item,
      });
      if (item.outcome === "promoted") result.promoted += 1;
      else result.leftForReview += 1;
    };

    if (candidate.scope !== "in_scope") {
      record({ outcome: "left_for_review", trades: [], reason: `Triage says ${candidate.scope}.`, policyId: null });
      continue;
    }

    const state = detectStateScope(candidate.title);
    if (state !== null) {
      // Published federally, binds one state. Scoped to the source default it would reach every
      // contractor in the country — which is what happened to the Nevada approval before this gate.
      record({
        outcome: "left_for_review",
        trades: [],
        reason: `Title names ${state.state}, so this likely binds ${state.jurisdictionCode} rather than the whole country. Promote it with --jurisdiction=${state.jurisdictionCode} once you have read it.`,
        policyId: null,
      });
      continue;
    }

    const mapped = mapCitationsToTrades(await citationsFor(pool, candidate.id));
    if (mapped === null) {
      record({
        outcome: "left_for_review",
        trades: [],
        reason: "No citation the trade map covers, so the trades are a judgement.",
        policyId: null,
      });
      continue;
    }
    if (mapped.confidence !== "certain") {
      record({
        outcome: "left_for_review",
        trades: mapped.trades,
        reason: `Trade map is only ${mapped.confidence} here: ${mapped.rationale}`,
        policyId: null,
      });
      continue;
    }
    if (candidate.effectiveOn === null) {
      // The commonest reason a qualifying rule still waits, and the right one.
      record({
        outcome: "left_for_review",
        trades: mapped.trades,
        reason: "The register stated no effective date, and an intimation would quote it to a supplier.",
        policyId: null,
      });
      continue;
    }

    if (options.dryRun) {
      record({ outcome: "promoted", trades: mapped.trades, reason: mapped.rationale, policyId: null });
      continue;
    }

    try {
      const policyId = await promoteCandidate(
        pool,
        {
          candidateId: candidate.id,
          affectedTrades: mapped.trades,
          reviewedBy: `auto:${TRADE_MAP_VERSION}`,
          automatic: { mapVersion: TRADE_MAP_VERSION, rationale: mapped.rationale },
        },
        deps,
      );
      record({ outcome: "promoted", trades: mapped.trades, reason: mapped.rationale, policyId });
      logger.info("Policy promoted automatically", {
        documentNumber: candidate.documentNumber,
        trades: mapped.trades,
        mapVersion: TRADE_MAP_VERSION,
      });
    } catch (error) {
      // A refusal from upsertPolicy — an unknown trade, a jurisdiction with no boundary — leaves
      // the candidate exactly where it was, which is the correct outcome and not a failure of the run.
      const reason = error instanceof Error ? error.message : String(error);
      record({ outcome: "left_for_review", trades: mapped.trades, reason, policyId: null });
      logger.warn("Automatic promotion refused", { documentNumber: candidate.documentNumber, reason });
    }
  }

  return result;
}

export interface AutoPromotedPolicy {
  policyCode: string;
  title: string;
  affectedTrades: string[];
  enforcementDate: string;
  mapVersion: string;
  rationale: string;
  sourceUrl: string | null;
}

/** What went through unattended, newest first. The point of automation you can still inspect. */
export async function listAutoPromoted(pool: Pool, limit = 50): Promise<AutoPromotedPolicy[]> {
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT policy_code, title, affected_trades, enforcement_date::text AS enforcement_date,
            trade_map_version, trade_rationale, source_url
       FROM regulatory_policies
      WHERE promoted_automatically
      ORDER BY retrieved_at DESC
      LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({
    policyCode: row.policy_code as string,
    title: row.title as string,
    affectedTrades: row.affected_trades as string[],
    enforcementDate: row.enforcement_date as string,
    mapVersion: row.trade_map_version as string,
    rationale: row.trade_rationale as string,
    sourceUrl: row.source_url as string | null,
  }));
}
