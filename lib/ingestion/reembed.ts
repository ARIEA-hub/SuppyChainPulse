/**
 * Re-embedding runner — brings every stored vector into the current embedding space.
 *
 * Selects rows whose vector is missing or carries provenance other than the configured model and
 * canonical weight (migration 0005), re-profiles them through the same functions live ingestion
 * uses, and writes back canonical trades, the new vector and its provenance.
 *
 * Properties the implementation relies on:
 *   - **Idempotent and resumable.** Selection is by staleness, so a second run finds nothing and a
 *     run interrupted half way resumes where it stopped.
 *   - **Keyset paging by id.** A row that fails is passed over rather than re-selected forever.
 *   - **Data problems are per row; provider problems stop the run.** A row whose trades cannot be
 *     profiled is reported and skipped. A provider error (rate limit, bad key) aborts: continuing
 *     would only fail the remaining rows the same way, and nothing is lost by stopping.
 *   - **Dry run spends nothing.** It profiles and reports without calling the embedding model, and
 *     estimates what the real run would cost (`estimatedTokens`; see lib/embeddings/estimate.ts).
 */
import type { Pool } from "pg";
import { mapSettledWithLimit } from "@/lib/async";
import { composeTradeEmbedding, toPgVector } from "@/lib/embeddings/composite";
import { addTokens, estimateCompositeTokens, ZERO_TOKENS, type TokenEstimate } from "@/lib/embeddings/estimate";
import type { EmbeddingProvider } from "@/lib/embeddings/provider";
import { staleEmbeddingPredicate, storedWeight, type EmbeddedTable } from "@/lib/embeddings/provenance";
import { ContractorTradeError, planContractorProfile } from "@/lib/ingestion/contractors";
import { planPolicyProfile, PolicyTradeError } from "@/lib/ingestion/policies";
import { consoleLogger, type Logger } from "@/lib/logger";
import { canonicalEmbeddingText, canonicalizeTradeList, type TradeSlug } from "@/lib/pipeline/normalizer";

export type ReembedTarget = "contractors" | "signals" | "policies";
export const REEMBED_TARGETS: readonly ReembedTarget[] = ["contractors", "signals", "policies"];

/** A row that cannot be profiled from its stored data. Recorded and skipped, never retried. */
export class ReembedDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReembedDataError";
  }
}

interface Plan {
  canonicalText: string;
  rawText: string;
  /** Canonicalised trade columns to write back alongside the vector. */
  updates: Record<string, string | string[] | null>;
}

interface TargetSpec {
  table: EmbeddedTable;
  columns: string;
  plan(row: Record<string, unknown>): Plan;
}

const SPECS: Record<ReembedTarget, TargetSpec> = {
  contractors: {
    table: "contractors",
    columns: "id::text, primary_trade, secondary_trades, capabilities_summary",
    plan(row) {
      const plan = planContractorProfile({
        primaryTrade: row.primary_trade as string,
        secondaryTrades: row.secondary_trades as string[] | null,
        capabilitiesSummary: row.capabilities_summary as string | null,
      });
      return {
        canonicalText: plan.canonicalText,
        rawText: plan.rawText,
        updates: {
          primary_trade: plan.primaryTrade,
          // Preserve NULL-vs-empty as stored; only canonicalise what was declared.
          secondary_trades: row.secondary_trades === null ? null : plan.secondaryTrades,
          standardized_category: plan.categories,
        },
      };
    },
  },
  signals: {
    table: "macro_signals",
    columns: "id::text, title, description, raw_signal_text, required_trades, standardized_category",
    plan(row) {
      const required = canonicalizeTradeList(row.required_trades as string[]);
      const tagged = canonicalizeTradeList(row.standardized_category as string[]);
      const unknown = [...required.unknown, ...tagged.unknown];
      if (unknown.length > 0) throw new ReembedDataError(`unknown trade(s): ${unknown.join(", ")}`);
      const categories = [...new Set<TradeSlug>([...required.categories, ...tagged.categories])].sort();
      if (required.categories.length === 0) throw new ReembedDataError("no required trade");
      // Signals ingested before 0004 have no raw text; title and description are what was said.
      const rawText =
        (row.raw_signal_text as string | null) ??
        [row.title as string, (row.description as string | null) ?? ""].filter(Boolean).join("\n");
      return {
        canonicalText: canonicalEmbeddingText(categories),
        rawText,
        updates: { required_trades: required.categories, standardized_category: categories },
      };
    },
  },
  policies: {
    table: "regulatory_policies",
    columns: "id::text, title, impact_summary, affected_trades",
    plan(row) {
      const plan = planPolicyProfile({
        title: row.title as string,
        impactSummary: row.impact_summary as string | null,
        affectedTrades: row.affected_trades as string[],
      });
      return { canonicalText: plan.canonicalText, rawText: plan.rawText, updates: { affected_trades: plan.affectedTrades } };
    },
  },
};

export interface ReembedDeps {
  pool: Pool;
  /** Omitted only in a dry run. */
  embeddings?: EmbeddingProvider;
  /** The embedding space to converge on. `model` must match the provider's in a real run. */
  model: string;
  canonicalWeight: number;
  logger?: Logger;
}

export interface ReembedOptions {
  batchSize?: number;
  concurrency?: number;
  dryRun?: boolean;
  /**
   * Re-embed every row, not only the stale ones. Needed when the vectors are nominally in the right
   * space but were not produced by the current pipeline — seeded fixtures, or rows written before the
   * canonical text changed shape.
   */
  force?: boolean;
}

export interface ReembedReport {
  target: ReembedTarget;
  /** Stale rows found. */
  stale: number;
  /** Rows written with a fresh vector (0 in a dry run). */
  reembedded: number;
  /** Rows whose stored trades would change on canonicalisation. */
  tradeChanges: number;
  failed: Array<{ id: string; reason: string }>;
  /** Tokens the rows profiled in this run would send to the embedding model. */
  estimatedTokens: TokenEstimate;
  dryRun: boolean;
}

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/** Marks a row not attempted because the run was already stopping. Never reported as a failure. */
class NotAttempted extends Error {}

function isDataError(error: unknown): boolean {
  return error instanceof ReembedDataError || error instanceof ContractorTradeError || error instanceof PolicyTradeError;
}

function differs(before: unknown, after: unknown): boolean {
  return JSON.stringify(before ?? null) !== JSON.stringify(after ?? null);
}

export async function reembedTarget(
  target: ReembedTarget,
  deps: ReembedDeps,
  options: ReembedOptions = {},
): Promise<ReembedReport> {
  const spec = SPECS[target];
  const batchSize = options.batchSize ?? 100;
  const concurrency = options.concurrency ?? 4;
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const logger = deps.logger ?? consoleLogger;
  if (!dryRun && !deps.embeddings) throw new Error("an embedding provider is required unless dryRun is set");
  if (!dryRun && deps.embeddings && deps.embeddings.model !== deps.model) {
    throw new Error(`provider model "${deps.embeddings.model}" does not match target space "${deps.model}"`);
  }

  const report: ReembedReport = {
    target,
    stale: 0,
    reembedded: 0,
    tradeChanges: 0,
    failed: [],
    estimatedTokens: ZERO_TOKENS,
    dryRun,
  };
  const weight = storedWeight(deps.canonicalWeight);
  let cursor = NIL_UUID;
  // Set by the first provider error: no further API calls start, in this batch or any later one.
  let stopping = false;

  for (;;) {
    // Under --force the space parameters are unused, so they are left out of the statement entirely:
    // binding a parameter no expression references gives Postgres no type to infer.
    const { rows } = await deps.pool.query<Record<string, unknown>>(
      `SELECT ${spec.columns}
         FROM ${spec.table}
        WHERE id > $1::uuid${force ? "" : ` AND ${staleEmbeddingPredicate(2, 3)}`}
        ORDER BY id
        LIMIT ${force ? "$2" : "$4"}`,
      force ? [cursor, batchSize] : [cursor, deps.model, weight, batchSize],
    );
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id as string;
    report.stale += rows.length;

    const outcomes = await mapSettledWithLimit(rows, concurrency, async (row) => {
      if (stopping) throw new NotAttempted();
      const plan = spec.plan(row);
      const changed = Object.entries(plan.updates).some(([column, value]) => differs(row[column], value));
      const tokens = estimateCompositeTokens(plan.canonicalText, plan.rawText);
      if (dryRun) return { changed, written: false, tokens };

      let embedding;
      try {
        embedding = await composeTradeEmbedding(
          deps.embeddings!,
          { canonicalText: plan.canonicalText, rawText: plan.rawText },
          deps.canonicalWeight,
        );
      } catch (error) {
        // Calling again into a rate limit or with a bad key only fails the same way, faster.
        stopping = true;
        throw error;
      }
      const columns = Object.keys(plan.updates);
      const assignments = columns.map((column, index) => `${column} = $${index + 2}`).join(", ");
      const base = columns.length + 2;
      await deps.pool.query(
        `UPDATE ${spec.table}
            SET ${assignments},
                embedding = $${base}::vector,
                embedding_model = $${base + 1},
                embedding_canonical_weight = $${base + 2},
                embedded_at = clock_timestamp()
          WHERE id = $1`,
        [row.id, ...Object.values(plan.updates), toPgVector(embedding.vector), deps.model, weight],
      );
      return { changed, written: true, tokens };
    });

    let fatal: unknown;
    outcomes.forEach((outcome, index) => {
      const id = rows[index].id as string;
      if (outcome.status === "fulfilled") {
        if (outcome.value.changed) report.tradeChanges++;
        if (outcome.value.written) report.reembedded++;
        report.estimatedTokens = addTokens(report.estimatedTokens, outcome.value.tokens);
      } else if (outcome.reason instanceof NotAttempted) {
        // Still stale; the next run picks it up.
      } else if (isDataError(outcome.reason)) {
        const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        report.failed.push({ id, reason });
        logger.warn("Row skipped: stored trades cannot be profiled", { target, id, reason });
      } else {
        fatal ??= outcome.reason;
      }
    });
    // Rows written in this batch are kept; the next run resumes from what is still stale.
    if (fatal) throw fatal;
  }

  return report;
}

export async function reembedAll(
  deps: ReembedDeps,
  options: ReembedOptions & { targets?: readonly ReembedTarget[] } = {},
): Promise<ReembedReport[]> {
  const reports: ReembedReport[] = [];
  for (const target of options.targets ?? REEMBED_TARGETS) reports.push(await reembedTarget(target, deps, options));
  return reports;
}
