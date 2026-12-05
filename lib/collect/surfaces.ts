/**
 * The two review lists whose exposure is recorded: the candidate queue and a requirement's supply
 * options. Each function describes the order the list was already shown in; neither reorders it.
 *
 * Collection never gets in the way of the work. If the record cannot be written, a warning is logged
 * and the reviewer carries on. A gap in the log is a smaller harm than a queue nobody can open.
 */
import type { Pool } from "pg";
import { logExposure, type ExposedItem, type ExposureContext } from "@/lib/collect/exposure";
import { consoleLogger, type Logger } from "@/lib/logger";

/** Bump when a list's ordering rule changes, so old and new rows are never compared as one ranking. */
export const CANDIDATE_QUEUE_RANKER = "published_desc_v1";
export const SUPPLY_OPTIONS_RANKER = "verdict_leadtime_score_v1";

async function record(pool: Pool, context: ExposureContext, items: readonly ExposedItem[], logger: Logger): Promise<number> {
  try {
    return await logExposure(pool, context, items);
  } catch (error) {
    logger.warn("exposure not recorded", { surface: context.surface, error: error instanceof Error ? error.message : String(error) });
    return 0;
  }
}

export function recordCandidateQueue(
  pool: Pool,
  candidates: ReadonlyArray<{ id: string; publishedOn: string; scope: string }>,
  viewer: string,
  options: { outOfScopeHidden: boolean },
  logger: Logger = consoleLogger,
): Promise<number> {
  const filter = options.outOfScopeHidden ? "out-of-scope documents hidden" : "all scopes shown";
  return record(
    pool,
    { surface: "candidate_queue", viewer, rankerVersion: CANDIDATE_QUEUE_RANKER },
    candidates.map((candidate) => ({
      itemType: "policy_candidate",
      itemId: candidate.id,
      rankBasis: `published ${candidate.publishedOn}, newest first; triage ${candidate.scope}; ${filter}`,
    })),
    logger,
  );
}

export function recordSupplyOptions(
  pool: Pool,
  options: ReadonlyArray<{ matchId: string; verdict: string; leadTimeWeeks: number | null; score: number }>,
  viewer: string,
  logger: Logger = consoleLogger,
): Promise<number> {
  return record(
    pool,
    { surface: "supply_options", viewer, rankerVersion: SUPPLY_OPTIONS_RANKER },
    options.map((option) => ({
      itemType: "requirement_match",
      itemId: option.matchId,
      rankBasis: `verdict ${option.verdict}, then lead time ${option.leadTimeWeeks === null ? "unknown" : `${option.leadTimeWeeks} weeks`}, then score ${option.score}`,
    })),
    logger,
  );
}
