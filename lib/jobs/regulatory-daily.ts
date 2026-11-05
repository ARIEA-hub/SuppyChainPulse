/**
 * The daily regulatory run: poll every pollable register, then promote what qualifies.
 *
 * One scheduled job rather than three, because the order is the requirement — promotion should see
 * what the polls just brought in — and a single job gives that order without relying on staggered
 * clock times. Each step still has its own heartbeat (`poll:US_FEDERAL_REGISTER`, `poll:EU_EURLEX`,
 * `auto-promote`), because the freshness check judges each register on its own: a healthy poll of
 * one must not mask a dead poll of another.
 *
 * ── What "fails loudly" means here ─────────────────────────────────────────────────────────────
 *
 * A failing step does not stop the others (a down register should not stop the other register being
 * polled, or the queue being promoted) and is never swallowed: it is written to `job_heartbeats`,
 * logged at error level, and the job as a whole then fails, so the queue's own failed-job record and
 * its retry both engage.
 *
 * The case that needs saying out loud is auto-promotion, because `autoPromotePending` is designed to
 * *keep going*: when promoting one candidate throws — the embedding provider is down, a boundary is
 * missing — it records "left for review" with the error as the reason and moves on. That is right
 * for a person at a terminal who reads the list, and wrong for a timer, where a missing embedding key
 * would turn every qualifying rule into a quiet "left for review" for as long as nobody looked. So:
 *
 *   - the embedding provider is built **before** any candidate is considered, and failing to build
 *     it (no `OPENAI_API_KEY`) fails the step even if nothing was waiting;
 *   - after the run, any candidate left for review for a reason that is **not** one of the review
 *     gates is an unexpected refusal, and fails the step. The gates are listed below and a test pins
 *     them against the real wording, so a reworded gate cannot silently turn into a failure, nor a
 *     failure into a gate.
 */
import type { Pool } from "pg";
import {
  createDefaultEmbeddingProvider,
  loadEmbeddingConfig,
  type EmbeddingProvider,
} from "@/lib/embeddings/provider";
import { AUTO_PROMOTE_JOB, sourcePollJob } from "@/lib/jobs/heartbeat";
import { runStep, type StepDetail, type StepOutcome } from "@/lib/jobs/run-step";
import { consoleLogger, type Logger } from "@/lib/logger";
import { autoPromotePending, type AutoPromoteItem } from "@/lib/regulatory/auto-promote";
import { ingestDocuments, listSources, recordPoll, type RegulatorySource } from "@/lib/regulatory/candidates";
import { createEuAdapter } from "@/lib/regulatory/eu-classification";
import { fetchFinalRules, type RegulatoryDocument } from "@/lib/regulatory/federal-register";

export const REGULATORY_DAILY_JOB = "regulatory-daily";

/** How far back the first poll of a never-polled source reaches. */
const FIRST_POLL_DAYS = 30;

// -----------------------------------------------------------------------------------------------
// Adapters — one per register, keyed by source code
// -----------------------------------------------------------------------------------------------

export interface SourceAdapter {
  fetch(source: RegulatorySource, since: string): Promise<RegulatoryDocument[]>;
}

/**
 * Enough for a catch-up after a long outage without an unbounded response. Both adapters return
 * oldest first, so a run that hits the cap has advanced through a contiguous prefix and the next run
 * continues from there rather than skipping a gap.
 */
const FEDERAL_REGISTER_LIMIT = 500;

export const SOURCE_ADAPTERS: Readonly<Record<string, SourceAdapter>> = {
  US_FEDERAL_REGISTER: {
    fetch: (source, since) => fetchFinalRules({ since, limit: FEDERAL_REGISTER_LIMIT, apiBase: source.apiBase ?? undefined }),
  },
  // The acts, each joined to what the register says it is about, so triage has something to read.
  // An EU act carries no CFR citation; without this every one lands in the queue as "unknown".
  EU_EURLEX: createEuAdapter(),
};

// -----------------------------------------------------------------------------------------------
// Which refusals are the review gates working, and which are something breaking
// -----------------------------------------------------------------------------------------------

/**
 * The reasons `autoPromotePending` gives when a candidate is deliberately held for a person. These
 * are the gates doing their job and are not failures. Anything else that leaves a candidate
 * unpromoted — an embedding error, a refused jurisdiction, a database error — is.
 *
 * The strings live in `lib/regulatory/auto-promote.ts`. A test runs every gate against the real
 * function and asserts it is recognised here.
 */
export const REVIEW_GATE_PREFIXES: readonly string[] = [
  "Triage says",
  "Title names",
  "No citation the trade map covers",
  "Trade map is only",
  "The register stated no effective date",
];

export const isReviewGate = (reason: string): boolean => REVIEW_GATE_PREFIXES.some((prefix) => reason.startsWith(prefix));

export const unexpectedRefusals = (items: readonly AutoPromoteItem[]): AutoPromoteItem[] =>
  items.filter((item) => item.outcome === "left_for_review" && !isReviewGate(item.reason));

// -----------------------------------------------------------------------------------------------
// The job
// -----------------------------------------------------------------------------------------------

export interface RegulatoryDailyDeps {
  pool: Pool;
  logger?: Logger;
  /** Replaceable so a test never touches a network. Defaults to the real registers. */
  adapters?: Readonly<Record<string, SourceAdapter>>;
  /** Builds the embedding provider. Throws if it cannot — that is a step failure, not a skip. */
  createEmbeddings?: () => { provider: EmbeddingProvider; canonicalWeight: number };
  now?: () => Date;
}

export interface RegulatoryDailyResult {
  steps: StepOutcome[];
  failed: StepOutcome[];
}

const isoDaysAgo = (days: number, now: Date): string => new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);

function defaultEmbeddings(): { provider: EmbeddingProvider; canonicalWeight: number } {
  const config = loadEmbeddingConfig();
  // Throws "OPENAI_API_KEY is required to generate embeddings" when the key is absent.
  return { provider: createDefaultEmbeddingProvider(config), canonicalWeight: config.canonicalWeight };
}

async function pollSource(
  pool: Pool,
  source: RegulatorySource,
  adapters: Readonly<Record<string, SourceAdapter>>,
  now: Date,
): Promise<StepDetail> {
  const adapter = adapters[source.code];
  if (adapter === undefined) {
    // Enabled and pollable, but nothing here knows how to read it. Skipping would be exactly the
    // silent failure the heartbeat exists to expose.
    throw new Error(`Source ${source.code} is enabled and pollable, but this build has no adapter for it.`);
  }
  const since = source.lastDocumentDate ?? isoDaysAgo(FIRST_POLL_DAYS, now);
  const documents = await adapter.fetch(source, since);
  const result = await ingestDocuments(pool, source.code, documents);
  // Only after the ingest has succeeded: a run that fails part-way is re-fetched from the same
  // `since` and ingestion is idempotent, so nothing is lost and nothing duplicated.
  await recordPoll(pool, source.code, result.newestPublishedOn);
  return {
    since,
    fetched: result.fetched,
    inserted: result.inserted,
    refreshed: result.refreshed,
    settled: result.settled,
    reviewable: result.reviewable,
  };
}

async function promoteStep(deps: RegulatoryDailyDeps, sources: readonly RegulatorySource[], logger: Logger): Promise<StepDetail> {
  const eligible = sources.filter((source) => source.enabled && source.autoPromote);
  if (eligible.length === 0) return { sources: 0, considered: 0, promoted: 0, leftForReview: 0 };

  // Built first, whether or not anything is waiting: a missing key should fail today, not on the
  // first morning a qualifying rule appears and finds no way to be embedded.
  const { provider, canonicalWeight } = (deps.createEmbeddings ?? defaultEmbeddings)();

  let considered = 0;
  let promoted = 0;
  let leftForReview = 0;
  const unexpected: AutoPromoteItem[] = [];

  for (const source of eligible) {
    const result = await autoPromotePending(
      deps.pool,
      { sourceCode: source.code, logger },
      { pool: deps.pool, embeddings: provider, canonicalWeight },
    );
    considered += result.considered;
    promoted += result.promoted;
    leftForReview += result.leftForReview;
    unexpected.push(...unexpectedRefusals(result.items));
  }

  if (unexpected.length > 0) {
    const sample = unexpected
      .slice(0, 3)
      .map((item) => `${item.documentNumber}: ${item.reason}`)
      .join(" | ");
    throw new Error(
      `${unexpected.length} candidate(s) were refused for a reason that is not a review gate, so something is wrong ` +
        `rather than merely waiting for a person. ${promoted} promoted before the failure was counted. First: ${sample}`,
    );
  }

  return { sources: eligible.length, considered, promoted, leftForReview };
}

export async function runRegulatoryDaily(deps: RegulatoryDailyDeps): Promise<RegulatoryDailyResult> {
  const logger = deps.logger ?? consoleLogger;
  const adapters = deps.adapters ?? SOURCE_ADAPTERS;
  const now = (deps.now ?? (() => new Date()))();

  const sources = await listSources(deps.pool);
  const steps: StepOutcome[] = [];

  for (const source of sources.filter((candidate) => candidate.enabled && candidate.apiBase !== null)) {
    steps.push(await runStep(deps.pool, sourcePollJob(source.code), logger, () => pollSource(deps.pool, source, adapters, now)));
  }

  // Runs whatever the polls did: what is already waiting should not be held up by a register that is down today.
  steps.push(await runStep(deps.pool, AUTO_PROMOTE_JOB, logger, () => promoteStep(deps, sources, logger)));

  return { steps, failed: steps.filter((step) => !step.ok) };
}
