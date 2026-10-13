import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { mapSettledWithLimit } from "@/lib/async";
import { getPool } from "@/lib/db/pool";
import { consoleLogger, type Logger } from "@/lib/logger";
import { screeningClearPredicate } from "@/lib/compliance/sanctions-gate";
import type { Verdict } from "@/lib/pipeline/verification";
import { composeOutreachMessage, issueUnsubscribeTokens, normalizeEmail } from "@/lib/outreach/compliance";
import { activeCalibration } from "@/lib/pipeline/calibrations";
import { createAnthropicCopyGenerator } from "@/lib/pipeline/copy";
import {
  classifyMatch,
  loadPipelineConfig,
  METERS_PER_MILE,
  SIMILARITY_TOLERANCE,
  type PipelineConfig,
} from "@/lib/pipeline/config";
import { buildMaskedPayload, type OutreachCopyPayload } from "@/lib/pipeline/masking";
import {
  describeSpace,
  inEmbeddingSpacePredicate,
  isInEmbeddingSpace,
  storedWeight,
} from "@/lib/embeddings/provenance";
import {
  SignalNotFoundError,
  SignalNotReadyError,
  type ContractorCandidate,
  type DisclosureMode,
  type MatchStatus,
  type MatchTier,
  type OutreachCopyGenerator,
  type PipelineResult,
  type PolicyNoticeCandidate,
  type SignalProcessingPayload,
  type SignalRecord,
} from "@/lib/pipeline/types";

export interface PipelineDeps {
  pool: Pool;
  copyGenerator: OutreachCopyGenerator;
  config: PipelineConfig;
  logger: Logger;
}

const payloadSchema = z.object({ signalId: z.uuid() });

/** Statuses at which a row is still ours to rewrite; anything later belongs to the outreach/reply lifecycle. */
const REWRITABLE_STATUS: MatchStatus = "detected";

/**
 * Whether a match that scored high enough to dispatch must wait for a verification verdict instead.
 *
 * The 13 Oct 2026 calibration found the embedding's blind spot: an auto-body shop scored 0.9422
 * against structural welding, a residential HVAC firm 0.9401 against a data hall, a residential
 * roofer 0.9352 against a warehouse re-roof. All three outrank most true positives, so no threshold
 * separates them — only the setting does, and the contractor states it in their own words.
 *
 * A `qualified` verdict releases the hold. `not_qualified` and `uncertain` keep it, and so does the
 * absence of any verdict: this is the same fail-closed shape as consent and screening.
 */
export function isHeldForVerification(
  tier: MatchTier,
  riskMarker: string | null,
  verdict: Verdict | null,
): boolean {
  if (tier !== "high_priority") return false;
  if (riskMarker === null) return false;
  return verdict !== "qualified";
}

/**
 * Spec §4 Phases 2-3 + §7.1, as amended by the Asymmetric Signal Masking decision.
 *
 * A **public** signal is matched and disclosed in full, exactly as in Phase 1.
 *
 * A **confidential** signal (`project_visibility_state = false`) is no longer halted. It fans out
 * along two paths that each withhold the project itself:
 *
 *   1. *Targeted routing* — verified contractors only, within the normal radius, with the
 *      project's name, description, exact location and exact budget suppressed.
 *   2. *Macro compliance* — regulatory notices carrying no project reference at all, scoped to
 *      the policy's jurisdiction rather than the project's radius, because scoping them by radius
 *      would leak the project's location through the recipient set.
 *
 * Contractors reached by path 1 are excluded from path 2 for the same signal: two correlated
 * messages are both redundant and a second inference channel.
 *
 * Only vectors from the active embedding space are ever compared: a signal outside it is refused
 * (retryable), and contractors or policies outside it are skipped and counted until
 * `npm run embeddings:reembed` brings them in.
 *
 * Outreach compliance: contractors are never matched when their address is on the suppression list,
 * when they have no current clear denied-party screening result (migration 0008 — the strict-liability
 * stop), or when they are in a country that requires prior consent and have none on file (Canada,
 * Australia — migration 0007). Every row also records the approved calibration in force when it was
 * scored (migration 0010), so a historical match stays explainable after the threshold moves. A
 * row is only queued once its copy carries the fixed compliance footer (sender, postal address,
 * advertisement notice, unsubscribe link). With no sender identity configured nothing is queued and no
 * copy is generated; matches are kept as 'detected' until it is set. Migration 0006 enforces both in
 * the database.
 *
 * Safe to run repeatedly for the same signal (BullMQ retries, manual re-runs): rows are upserted
 * on (signal_id, contractor_id), copy is not regenerated, and rows past 'detected' are untouched.
 */
export async function executeSignalPipeline(
  payload: SignalProcessingPayload,
  overrides: Partial<PipelineDeps> = {},
): Promise<PipelineResult> {
  const { signalId } = payloadSchema.parse(payload);
  const deps: PipelineDeps = {
    pool: overrides.pool ?? getPool(),
    copyGenerator: overrides.copyGenerator ?? createAnthropicCopyGenerator(),
    config: overrides.config ?? loadPipelineConfig(),
    logger: overrides.logger ?? consoleLogger,
  };
  const { pool, config, logger } = deps;

  // 1. Fetch signal metadata.
  const signal = await fetchSignal(pool, signalId);
  const confidential = !signal.projectVisibilityState;

  // 2. DISCLOSURE GATE.
  if (confidential && config.confidentialDisclosureMode === "halt") {
    return haltByPrivacyGate(pool, signal.id, logger);
  }

  if (!signal.hasEmbedding) {
    throw new SignalNotReadyError(signal.id, "embedding is NULL (ingestion has not vectorised it yet)");
  }

  // EMBEDDING-SPACE GUARD. A score between vectors from different models or compositions is a number,
  // not a similarity the threshold was calibrated for. The signal must be in the active space; every
  // contractor and policy it is compared with is held to the same space in SQL below.
  const signalSpace = { model: signal.embeddingModel, canonicalWeight: signal.embeddingCanonicalWeight };
  if (!isInEmbeddingSpace(signalSpace, config.embeddingSpace)) {
    throw new SignalNotReadyError(
      signal.id,
      `its embedding is from ${describeSpace(signalSpace)}, not the active space ` +
        `${config.embeddingSpace.model} at weight ${storedWeight(config.embeddingSpace.canonicalWeight)}; ` +
        "run `npm run embeddings:reembed`",
    );
  }

  if (confidential) {
    logger.info("[PRIVACY GATE]: Signal visibility is OFF.", {
      signalId: signal.id,
      detail: "applying asymmetric masking: verified-only targeted routing plus policy-only notices",
    });
    await markProcessedType(pool, signal.id, "confidential_masked");
  }

  // 3. TARGETED ROUTING — spatial + semantic match. Confidential signals reach verified contractors only.
  const disclosureMode: DisclosureMode = confidential ? "masked" : "full";
  const [candidates, staleContractorsSkipped, consentBlocked, screeningBlocked, calibration] = await Promise.all([
    findCandidates(pool, signal.id, config, { verifiedOnly: confidential, disclosureMode }),
    countStaleCandidates(pool, signal.id, config, confidential),
    countConsentBlocked(pool, signal.id, config, confidential),
    countScreeningBlocked(pool, signal.id, config, confidential),
    activeCalibration(pool, config.embeddingSpace),
  ]);
  const pending = candidates.filter((c) => c.existingStatus === null || c.existingStatus === REWRITABLE_STATUS);

  // 4. MACRO COMPLIANCE — regulatory notices, confidential signals only.
  const [policyCandidates, stalePoliciesSkipped] = confidential
    ? await Promise.all([
        findPolicyNotices(pool, signal.id, config, candidates.map((c) => c.contractorId)),
        countStalePolicies(pool, signal.id, config),
      ])
    : [[], 0];
  if (screeningBlocked > 0) {
    logger.warn("Contractors skipped for want of a current clear sanctions screening result", {
      signalId: signal.id,
      screeningBlocked,
    });
  }
  if (consentBlocked > 0) {
    logger.warn("Contractors skipped for want of consent; record it in consent_records before mailing them", {
      signalId: signal.id,
      consentBlocked,
    });
  }
  if (staleContractorsSkipped > 0 || stalePoliciesSkipped > 0) {
    logger.warn("Skipped vectors outside the active embedding space; run `npm run embeddings:reembed`", {
      signalId: signal.id,
      activeSpace: config.embeddingSpace,
      staleContractorsSkipped,
      stalePoliciesSkipped,
    });
  }
  const pendingPolicies = policyCandidates.filter(
    (c) => c.existingStatus === null || c.existingStatus === REWRITABLE_STATUS,
  );

  const alreadyProcessed =
    candidates.length - pending.length + (policyCandidates.length - pendingPolicies.length);

  // 5. COPY GENERATION — outside any transaction, so slow LLM calls never pin a DB connection or
  //    roll back other contractors' work when one call fails. Skipped entirely without a sender
  //    identity: copy that could never be queued is not worth paying for.
  const sender = config.outreachSender;
  const queueable: Array<{ key: string; payload: OutreachCopyPayload }> = [
    ...pending
      // Held matches are not dispatched, so their copy is never generated: holding before the
      // outreach-model call is what makes a false positive cost nothing.
      .filter((candidate) => candidate.tier === "high_priority" && !candidate.heldForVerification)
      .map((candidate) => ({
        key: candidate.contractorId,
        payload: confidential
          ? buildMaskedPayload({
              companyName: candidate.companyName,
              trade: candidate.matchedTrade,
              pillar: signal.pillar,
              budget: signal.allocatedBudget,
              currency: signal.currency,
              distanceMiles: candidate.distanceMiles,
              radiusMiles: config.radiusMiles,
            })
          : ({
              mode: "full",
              companyName: candidate.companyName,
              trade: candidate.matchedTrade,
              projectTitle: signal.title,
              projectDescription: signal.description,
              pillar: signal.pillar,
              budget: signal.allocatedBudget,
              currency: signal.currency,
              distanceMiles: candidate.distanceMiles,
            } satisfies OutreachCopyPayload),
      })),
    ...pendingPolicies.map((candidate) => ({
      key: candidate.contractorId,
      payload: {
        mode: "policy_only",
        companyName: candidate.companyName,
        trade: candidate.matchedTrade,
        policyCode: candidate.policyCode,
        policyTitle: candidate.policyTitle,
        jurisdiction: candidate.jurisdiction,
        impactSummary: candidate.impactSummary,
        enforcementDate: candidate.enforcementDate,
      } satisfies OutreachCopyPayload,
    })),
  ];
  const work = sender ? queueable : [];
  const heldNoSender = sender ? 0 : queueable.length;
  if (heldNoSender > 0) {
    logger.warn(
      "Outreach sender identity is not configured (OUTREACH_SENDER_LEGAL_NAME, OUTREACH_SENDER_POSTAL_ADDRESS, " +
        "OUTREACH_PUBLIC_BASE_URL); matches kept as 'detected' and no copy generated",
      { signalId: signal.id, heldNoSender },
    );
  }

  const settled = await mapSettledWithLimit(work, config.copyConcurrency, (item) =>
    deps.copyGenerator.generate(item.payload),
  );

  const rawCopy = new Map<string, string>();
  let copyFailures = 0;
  settled.forEach((outcome, index) => {
    const item = work[index];
    if (outcome.status === "fulfilled") {
      rawCopy.set(item.key, outcome.value);
    } else {
      copyFailures += 1;
      logger.error("Outreach copy generation failed; match kept as 'detected' for retry", {
        signalId: signal.id,
        contractorId: item.key,
        disclosureMode: item.payload.mode,
        error: outcome.reason,
      });
    }
  });

  // Compliance footer: appended by code with the recipient's unsubscribe token. A row is queued only
  // with a footer, and the database refuses a queued row whose copy lacks the token.
  const addressByContractor = new Map<string, string>(
    [...pending, ...pendingPolicies].map((candidate) => [candidate.contractorId, candidate.contactEmail]),
  );
  const tokens = sender
    ? await issueUnsubscribeTokens(
        pool,
        [...rawCopy.keys()].map((contractorId) => addressByContractor.get(contractorId) ?? ""),
      )
    : new Map<string, string>();
  const outreachFor = (contractorId: string): { copy: string; token: string } | null => {
    const copy = rawCopy.get(contractorId);
    const address = addressByContractor.get(contractorId);
    const token = address === undefined ? undefined : tokens.get(normalizeEmail(address));
    if (!sender || copy === undefined || token === undefined) return null;
    return { copy: composeOutreachMessage(copy, sender, token), token };
  };

  // 6. PERSIST atomically, re-checking visibility under a row lock.
  const rows: MatchRow[] = [
    ...pending.map((candidate) => {
      const outreach = outreachFor(candidate.contractorId);
      return {
        contractorId: candidate.contractorId,
        distanceMiles: candidate.distanceMiles,
        cosineSimilarity: candidate.cosineSimilarity,
        tier: candidate.tier,
        disclosureMode,
        policyId: null,
        generatedCopy: outreach?.copy ?? null,
        unsubscribeToken: outreach?.token ?? null,
        calibrationId: calibration?.id ?? null,
        heldForVerification: candidate.heldForVerification,
        riskMarker: candidate.heldForVerification ? candidate.riskMarker : null,
        embeddingModel: config.embeddingSpace.model,
        embeddingCanonicalWeight: storedWeight(config.embeddingSpace.canonicalWeight),
        status:
          candidate.tier === "high_priority" && !candidate.heldForVerification && outreach !== null
            ? "outreach_queued"
            : "detected",
      } satisfies MatchRow;
    }),
    ...pendingPolicies.map((candidate) => {
      const outreach = outreachFor(candidate.contractorId);
      return {
        contractorId: candidate.contractorId,
        distanceMiles: candidate.distanceMiles,
        cosineSimilarity: candidate.cosineSimilarity,
        // The SQL floor guarantees a tier; the fallback only guards float drift at the boundary.
        tier: classifyMatch(candidate.cosineSimilarity, config) ?? "secondary_niche",
        disclosureMode: "policy_only" as const,
        policyId: candidate.policyId,
        generatedCopy: outreach?.copy ?? null,
        unsubscribeToken: outreach?.token ?? null,
        calibrationId: calibration?.id ?? null,
        heldForVerification: false,
        riskMarker: null,
        embeddingModel: config.embeddingSpace.model,
        embeddingCanonicalWeight: storedWeight(config.embeddingSpace.canonicalWeight),
        status: outreach !== null ? "outreach_queued" : "detected",
      } satisfies MatchRow;
    }),
  ];

  const outcome = await persistMatches(pool, signal.id, rows, confidential);
  if (outcome === "halted") {
    logger.info("[PRIVACY GATE]: Signal visibility is OFF.", {
      signalId: signal.id,
      detail: "visibility changed while the pipeline was running; discarding all full-disclosure matches",
    });
    return { status: "halted_by_privacy_gate", signalId: signal.id, matched: 0 };
  }

  const result: PipelineResult = {
    status: "success",
    signalId: signal.id,
    disclosure: confidential ? "asymmetric" : "full",
    matched: rows.length,
    queued: rows.filter((row) => row.status === "outreach_queued").length,
    pendingVerification: rows.filter(
      (row) => row.disclosureMode !== "policy_only" && row.tier === "secondary_niche",
    ).length,
    copyFailures,
    alreadyProcessed,
    heldNoSender,
    consentBlocked,
    screeningBlocked,
    heldForVerification: pending.filter((candidate) => candidate.heldForVerification).length,
    maskedMatches: rows.filter((row) => row.disclosureMode === "masked").length,
    policyNotices: rows.filter((row) => row.disclosureMode === "policy_only").length,
    staleContractorsSkipped,
    stalePoliciesSkipped,
  };
  logger.info("Signal pipeline complete", { ...result });
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// Disclosure gate
// ---------------------------------------------------------------------------------------------------------------------

async function markProcessedType(pool: Pool, signalId: string, value: string): Promise<void> {
  await pool.query(
    `UPDATE macro_signals
        SET raw_payload = jsonb_set(COALESCE(raw_payload, '{}'::jsonb), '{processed_type}', $2::jsonb)
      WHERE id = $1`,
    [signalId, JSON.stringify(value)],
  );
}

/** Phase 1 behaviour, retained behind CONFIDENTIAL_DISCLOSURE_MODE=halt. */
async function haltByPrivacyGate(pool: Pool, signalId: string, logger: Logger): Promise<PipelineResult> {
  logger.info("[PRIVACY GATE]: Signal visibility is OFF.", {
    signalId,
    detail: "CONFIDENTIAL_DISCLOSURE_MODE=halt; no outbound matching, indexing internally only",
  });
  await markProcessedType(pool, signalId, "internal_only");
  return { status: "halted_by_privacy_gate", signalId, matched: 0 };
}

// ---------------------------------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------------------------------

interface SignalRow {
  id: string;
  title: string;
  description: string | null;
  pillar: string;
  allocated_budget: number;
  currency: string | null;
  project_visibility_state: boolean;
  required_trades: string[];
  has_embedding: boolean;
  embedding_model: string | null;
  embedding_canonical_weight: number | null;
}

async function fetchSignal(pool: Pool, signalId: string): Promise<SignalRecord> {
  const { rows } = await pool.query<SignalRow>(
    `SELECT id, title, description, pillar,
            allocated_budget::float8 AS allocated_budget,
            currency, project_visibility_state, required_trades,
            (embedding IS NOT NULL) AS has_embedding,
            embedding_model,
            embedding_canonical_weight::float8 AS embedding_canonical_weight
       FROM macro_signals
      WHERE id = $1`,
    [signalId],
  );
  const row = rows[0];
  if (!row) throw new SignalNotFoundError(signalId);
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    pillar: row.pillar,
    allocatedBudget: row.allocated_budget,
    currency: row.currency ?? "USD",
    projectVisibilityState: row.project_visibility_state,
    requiredTrades: row.required_trades,
    hasEmbedding: row.has_embedding,
    embeddingModel: row.embedding_model,
    embeddingCanonicalWeight: row.embedding_canonical_weight,
  };
}

interface CandidateRow {
  contractor_id: string;
  company_name: string;
  primary_trade: string;
  contact_email: string;
  matched_trade: string;
  distance_miles: number;
  cosine_similarity: number;
  existing_status: MatchStatus | null;
  /** Residential/consumer phrase in the contractor's capability, or null (migration 0012). */
  risk_marker: string | null;
  /** Newest verification verdict for this pairing, if one exists. */
  verification_verdict: Verdict | null;
}

/**
 * Contractors within `config.radiusMeters` of the signal that qualify for a required trade and score at least
 * `config.matchThreshold` (VECTOR_MATCH_THRESHOLD) cosine similarity, best first. The floor is compared with
 * `SIMILARITY_TOLERANCE` slack ($7) because pgvector's float4 storage cannot represent the threshold exactly.
 *
 * GEOGRAPHY notes: coordinates are EPSG:4326 (lon/lat); ST_DWithin and ST_Distance return METERS on the spheroid,
 * and ST_DWithin on geography is index-assisted by the GiST index on location_point. The signal's own stored
 * geography is used directly, so there is no lon/lat round-trip and no axis-order (x=lon, y=lat) mistake.
 *
 * `$6` restricts the search to verified contractors. Confidential signals set it, so masked outreach
 * reaches only the vetted supply network; `is_verified` defaults to false, meaning a fresh deployment
 * routes confidential work to nobody until someone affirmatively verifies a contractor.
 *
 * Guards against the traps in the reference query (which had no similarity floor):
 *   - NULL similarity sorts FIRST under ORDER BY ... DESC in Postgres. The `>= $4` floor already drops it
 *     (NULL >= x is never true); `c.embedding IS NOT NULL` is kept as an explicit, planner-friendly restatement.
 *   - NaN similarity (a zero-magnitude vector) is the sharp one: Postgres orders NaN above every number, so it
 *     would pass the floor, sort first and burn a LIMIT slot before the TS classifier could discard it.
 *     The explicit NaN exclusion below is what prevents that.
 */
const CANDIDATE_QUERY = `
  WITH scored AS (
    SELECT
      c.id                                                           AS contractor_id,
      c.company_name,
      c.primary_trade,
      c.contact_email,
      COALESCE(
        (SELECT t FROM unnest(s.required_trades) AS t WHERE t = c.primary_trade LIMIT 1),
        (SELECT t FROM unnest(s.required_trades) AS t WHERE t = ANY (c.secondary_trades) LIMIT 1)
      )                                                              AS matched_trade,
      (ST_Distance(c.location_point, s.location_point) / $3::float8) AS distance_miles,
      (1 - (c.embedding <=> s.embedding))::float8                    AS cosine_similarity,
      mo.match_status                                                AS existing_status,
      capability_risk_marker(c.capabilities_summary)                 AS risk_marker,
      mlv.verdict                                                    AS verification_verdict
    FROM macro_signals s
    JOIN contractors c
      ON c.is_active
     AND ${inEmbeddingSpacePredicate("c", 8, 9)}
     AND (NOT $6::boolean OR c.is_verified)
     AND (c.primary_trade = ANY (s.required_trades) OR c.secondary_trades && s.required_trades)
     AND ST_DWithin(c.location_point, s.location_point, $2::float8)
     AND NOT EXISTS (
       SELECT 1 FROM email_suppressions es WHERE es.email_normalized = normalize_email(c.contact_email)
     )
     AND outreach_consent_satisfied(c.id)
     AND ${screeningClearPredicate("c")}
    LEFT JOIN matched_opportunities mo
      ON mo.signal_id = s.id AND mo.contractor_id = c.id
    LEFT JOIN match_latest_verification mlv
      ON mlv.match_id = mo.id
    WHERE s.id = $1
      AND ${inEmbeddingSpacePredicate("s", 8, 9)}
  )
  SELECT *
    FROM scored
   WHERE cosine_similarity <> 'NaN'::float8
     AND cosine_similarity >= $4::float8 - $7::float8
   ORDER BY cosine_similarity DESC, distance_miles ASC, contractor_id ASC
   LIMIT $5::int
`;

/**
 * Contractors that pass every targeted-path filter except the embedding-space guard: active, right
 * trade, inside the radius, verified when required. They are skipped, not scored; the count is
 * surfaced so a stale supply network is visible rather than silently shrinking the match set.
 * `IS NOT TRUE` rather than `NOT`: with a NULL model the predicate is NULL, and `NOT NULL` would drop
 * exactly the legacy rows this is meant to count.
 */
const STALE_CANDIDATE_COUNT_QUERY = `
  SELECT count(*)::int AS n
    FROM macro_signals s
    JOIN contractors c
      ON c.is_active
     AND (NOT $3::boolean OR c.is_verified)
     AND (c.primary_trade = ANY (s.required_trades) OR c.secondary_trades && s.required_trades)
     AND ST_DWithin(c.location_point, s.location_point, $2::float8)
   WHERE s.id = $1
     AND ${inEmbeddingSpacePredicate("c", 4, 5)} IS NOT TRUE
`;

/**
 * Contractors that pass every targeted-path filter but may not lawfully be mailed a first message yet.
 * Counted so "no matches" in a consent-required country is visibly a consent gap, not a data problem.
 */
const CONSENT_BLOCKED_COUNT_QUERY = `
  SELECT count(*)::int AS n
    FROM macro_signals s
    JOIN contractors c
      ON c.is_active
     AND (NOT $3::boolean OR c.is_verified)
     AND (c.primary_trade = ANY (s.required_trades) OR c.secondary_trades && s.required_trades)
     AND ST_DWithin(c.location_point, s.location_point, $2::float8)
   WHERE s.id = $1
     AND NOT outreach_consent_satisfied(c.id)
`;

/**
 * Contractors that pass every targeted-path filter but have no current clear screening result.
 * Counted so a silent drop to zero matches is visibly a screening gap, not a data problem.
 */
const SCREENING_BLOCKED_COUNT_QUERY = `
  SELECT count(*)::int AS n
    FROM macro_signals s
    JOIN contractors c
      ON c.is_active
     AND (NOT $3::boolean OR c.is_verified)
     AND (c.primary_trade = ANY (s.required_trades) OR c.secondary_trades && s.required_trades)
     AND ST_DWithin(c.location_point, s.location_point, $2::float8)
   WHERE s.id = $1
     AND NOT ${screeningClearPredicate("c")}
`;

async function countScreeningBlocked(
  pool: Pool,
  signalId: string,
  config: PipelineConfig,
  verifiedOnly: boolean,
): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(SCREENING_BLOCKED_COUNT_QUERY, [
    signalId,
    config.radiusMeters,
    verifiedOnly,
  ]);
  return rows[0].n;
}

async function countConsentBlocked(
  pool: Pool,
  signalId: string,
  config: PipelineConfig,
  verifiedOnly: boolean,
): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(CONSENT_BLOCKED_COUNT_QUERY, [
    signalId,
    config.radiusMeters,
    verifiedOnly,
  ]);
  return rows[0].n;
}

async function countStaleCandidates(
  pool: Pool,
  signalId: string,
  config: PipelineConfig,
  verifiedOnly: boolean,
): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(STALE_CANDIDATE_COUNT_QUERY, [
    signalId,
    config.radiusMeters,
    verifiedOnly,
    config.embeddingSpace.model,
    config.embeddingSpace.canonicalWeight,
  ]);
  return rows[0].n;
}

async function findCandidates(
  pool: Pool,
  signalId: string,
  config: PipelineConfig,
  options: { verifiedOnly: boolean; disclosureMode: DisclosureMode },
): Promise<ContractorCandidate[]> {
  const { rows } = await pool.query<CandidateRow>(CANDIDATE_QUERY, [
    signalId,
    config.radiusMeters,
    METERS_PER_MILE,
    config.matchThreshold,
    config.maxResults,
    options.verifiedOnly,
    SIMILARITY_TOLERANCE,
    config.embeddingSpace.model,
    config.embeddingSpace.canonicalWeight,
  ]);

  return rows.flatMap((row) => {
    const tier = classifyMatch(row.cosine_similarity, config);
    // The SQL floor and the classifier share thresholds, so this only drops rows if they ever diverge.
    if (tier === null) return [];
    return [
      {
        contractorId: row.contractor_id,
        companyName: row.company_name,
        primaryTrade: row.primary_trade,
        contactEmail: row.contact_email,
        matchedTrade: row.matched_trade,
        distanceMiles: row.distance_miles,
        cosineSimilarity: row.cosine_similarity,
        tier,
        disclosureMode: options.disclosureMode,
        existingStatus: row.existing_status,
        riskMarker: row.risk_marker,
        verificationVerdict: row.verification_verdict,
        heldForVerification: isHeldForVerification(tier, row.risk_marker, row.verification_verdict),
      },
    ];
  });
}

interface PolicyRow {
  contractor_id: string;
  company_name: string;
  contact_email: string;
  matched_trade: string;
  distance_miles: number;
  cosine_similarity: number;
  policy_id: string;
  policy_code: string;
  policy_title: string;
  jurisdiction: string;
  impact_summary: string | null;
  enforcement_date: string;
  existing_status: MatchStatus | null;
}

/**
 * Regulatory notices for a confidential signal.
 *
 * Deliberately **not** radius-scoped. Notifying only contractors near the project would let
 * recipients triangulate its location from the boundary of the notified area, which is exactly the
 * disclosure the masking exists to prevent. Scope is instead the policy's own jurisdiction — which
 * is also what a regulatory notice actually means.
 *
 * Jurisdiction is tested **spatially**: a contractor is in scope when its location lies inside the
 * policy's boundary polygon. Comparing `contractors.jurisdiction` (the most specific boundary, e.g. a
 * county) with `policy.jurisdiction` by string would never match a federal or state policy, because
 * jurisdictions nest. The query is fail-closed by construction: an inner join on the boundary means a
 * policy without geometry produces no notices, and migration 0003 makes that state unreachable anyway
 * (foreign key on the policy, NOT NULL derived jurisdiction on every contractor).
 *
 * Relevance is the cosine similarity between the contractor and the *policy* embedding, never the
 * project's, so nothing about the project influences who is contacted. The same VECTOR_MATCH_THRESHOLD
 * floor applies as for targeted matches: a notice below it is noise.
 */
const POLICY_NOTICE_QUERY = `
  WITH relevant_policies AS (
    SELECT p.id, p.policy_code, p.title, p.jurisdiction, p.impact_summary,
           p.enforcement_date, p.affected_trades, p.embedding
      FROM regulatory_policies p
      JOIN macro_signals s ON s.id = $1
     WHERE ${inEmbeddingSpacePredicate("p", 7, 8)}
       AND p.affected_trades && s.required_trades
  ),
  scored AS (
    SELECT
      c.id                                                           AS contractor_id,
      c.company_name,
      c.contact_email,
      COALESCE(
        (SELECT t FROM unnest(p.affected_trades) AS t WHERE t = c.primary_trade LIMIT 1),
        (SELECT t FROM unnest(p.affected_trades) AS t WHERE t = ANY (c.secondary_trades) LIMIT 1)
      )                                                              AS matched_trade,
      (ST_Distance(c.location_point, s.location_point) / $2::float8) AS distance_miles,
      (1 - (c.embedding <=> p.embedding))::float8                    AS cosine_similarity,
      p.id                                                           AS policy_id,
      p.policy_code,
      p.title                                                        AS policy_title,
      p.jurisdiction,
      p.impact_summary,
      to_char(p.enforcement_date, 'YYYY-MM-DD')                      AS enforcement_date,
      mo.match_status                                                AS existing_status,
      ROW_NUMBER() OVER (
        PARTITION BY c.id ORDER BY (1 - (c.embedding <=> p.embedding)) DESC, p.enforcement_date ASC
      )                                                              AS policy_rank
    FROM relevant_policies p
    JOIN jurisdiction_boundaries jb ON jb.jurisdiction_code = p.jurisdiction
    CROSS JOIN macro_signals s
    JOIN contractors c
      ON c.is_active
     AND ${inEmbeddingSpacePredicate("c", 7, 8)}
     AND (c.primary_trade = ANY (p.affected_trades) OR c.secondary_trades && p.affected_trades)
     AND ST_Intersects(jb.boundary_geom, c.location_point)
     AND NOT EXISTS (
       SELECT 1 FROM email_suppressions es WHERE es.email_normalized = normalize_email(c.contact_email)
     )
     AND outreach_consent_satisfied(c.id)
     AND ${screeningClearPredicate("c")}
    LEFT JOIN matched_opportunities mo
      ON mo.contractor_id = c.id AND mo.policy_id = p.id AND mo.disclosure_mode = 'policy_only'
    WHERE s.id = $1
      AND NOT (c.id = ANY ($3::uuid[]))
      -- A contractor already linked to this signal was reached by the targeted path; a second,
      -- correlated message would be redundant and a further inference channel.
      AND NOT EXISTS (
        SELECT 1 FROM matched_opportunities m
         WHERE m.signal_id = s.id AND m.contractor_id = c.id
      )
  )
  SELECT *
    FROM scored
   WHERE cosine_similarity <> 'NaN'::float8
     AND cosine_similarity >= $5::float8 - $6::float8
     AND policy_rank = 1
     AND existing_status IS NULL
   ORDER BY cosine_similarity DESC, contractor_id ASC
   LIMIT $4::int
`;

/** Policies relevant to the signal (trade overlap) whose own vector is outside the active space. */
const STALE_POLICY_COUNT_QUERY = `
  SELECT count(*)::int AS n
    FROM regulatory_policies p
    JOIN macro_signals s ON s.id = $1
   WHERE p.affected_trades && s.required_trades
     AND ${inEmbeddingSpacePredicate("p", 2, 3)} IS NOT TRUE
`;

async function countStalePolicies(pool: Pool, signalId: string, config: PipelineConfig): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(STALE_POLICY_COUNT_QUERY, [
    signalId,
    config.embeddingSpace.model,
    config.embeddingSpace.canonicalWeight,
  ]);
  return rows[0].n;
}

async function findPolicyNotices(
  pool: Pool,
  signalId: string,
  config: PipelineConfig,
  excludedContractorIds: string[],
): Promise<PolicyNoticeCandidate[]> {
  if (config.policyNoticeMaxResults === 0) return [];
  const { rows } = await pool.query<PolicyRow>(POLICY_NOTICE_QUERY, [
    signalId,
    METERS_PER_MILE,
    excludedContractorIds,
    config.policyNoticeMaxResults,
    config.matchThreshold,
    SIMILARITY_TOLERANCE,
    config.embeddingSpace.model,
    config.embeddingSpace.canonicalWeight,
  ]);

  return rows.map((row) => ({
    contractorId: row.contractor_id,
    companyName: row.company_name,
    contactEmail: row.contact_email,
    matchedTrade: row.matched_trade,
    distanceMiles: row.distance_miles,
    cosineSimilarity: row.cosine_similarity,
    policyId: row.policy_id,
    policyCode: row.policy_code,
    policyTitle: row.policy_title,
    jurisdiction: row.jurisdiction,
    impactSummary: row.impact_summary,
    enforcementDate: row.enforcement_date,
    existingStatus: row.existing_status,
  }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------------------------------------------------

interface MatchRow {
  contractorId: string;
  distanceMiles: number;
  cosineSimilarity: number;
  tier: MatchTier;
  disclosureMode: DisclosureMode;
  policyId: string | null;
  generatedCopy: string | null;
  /** Required (and embedded in the copy) for 'outreach_queued'; see migration 0006. */
  unsubscribeToken: string | null;
  /** The approved calibration in force when this row was scored; null when none is approved yet. */
  calibrationId: string | null;
  /** Held above the high threshold pending verification, and the marker that held it (migration 0012). */
  heldForVerification: boolean;
  riskMarker: string | null;
  /** The embedding space this score came from; a score means nothing outside it (migration 0014). */
  embeddingModel: string;
  embeddingCanonicalWeight: number;
  status: Extract<MatchStatus, "detected" | "outreach_queued">;
}

const UPSERT_MATCH = `
  INSERT INTO matched_opportunities
    (signal_id, contractor_id, policy_id, spatial_distance_miles, vector_cosine_score,
     match_tier, disclosure_mode, match_status, generated_copy, unsubscribe_token, calibration_id,
     held_for_verification, verification_risk_marker, embedding_model, embedding_canonical_weight)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::numeric)
  ON CONFLICT (signal_id, contractor_id) DO UPDATE SET
    policy_id              = EXCLUDED.policy_id,
    spatial_distance_miles = EXCLUDED.spatial_distance_miles,
    vector_cosine_score    = EXCLUDED.vector_cosine_score,
    match_tier             = EXCLUDED.match_tier,
    disclosure_mode        = EXCLUDED.disclosure_mode,
    match_status           = EXCLUDED.match_status,
    generated_copy         = EXCLUDED.generated_copy,
    unsubscribe_token      = EXCLUDED.unsubscribe_token,
    calibration_id         = EXCLUDED.calibration_id,
    held_for_verification  = EXCLUDED.held_for_verification,
    verification_risk_marker = EXCLUDED.verification_risk_marker,
    embedding_model        = EXCLUDED.embedding_model,
    embedding_canonical_weight = EXCLUDED.embedding_canonical_weight
  WHERE matched_opportunities.match_status = 'detected'
`;

function clampCosine(value: number): number {
  // Float error can yield 1.0000000000000002; the column is CHECKed to [-1, 1].
  return Math.min(1, Math.max(-1, value));
}

/**
 * Write all rows in one transaction. The signal row is locked FOR SHARE first and its visibility re-read:
 * copy generation can take seconds, and a signal flipped to private in that window must not produce
 * full-disclosure outreach. (The triggers on matched_opportunities are the final backstop.)
 *
 * A signal that became confidential mid-run discards the whole batch rather than silently downgrading it
 * to masked: the copy was already written from unredacted data, so it cannot be reclassified. The next
 * run re-matches it under the confidential path with properly masked copy.
 */
async function persistMatches(
  pool: Pool,
  signalId: string,
  rows: MatchRow[],
  expectedConfidential: boolean,
): Promise<"committed" | "halted"> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN");

    const gate = await client.query<{ project_visibility_state: boolean }>(
      "SELECT project_visibility_state FROM macro_signals WHERE id = $1 FOR SHARE",
      [signalId],
    );
    if (gate.rows.length === 0) throw new SignalNotFoundError(signalId);

    const nowConfidential = !gate.rows[0].project_visibility_state;
    if (nowConfidential !== expectedConfidential) {
      await client.query("ROLLBACK");
      return "halted";
    }

    for (const row of rows) {
      await client.query(UPSERT_MATCH, [
        signalId,
        row.contractorId,
        row.policyId,
        row.distanceMiles,
        clampCosine(row.cosineSimilarity),
        row.tier,
        row.disclosureMode,
        row.status,
        row.generatedCopy,
        row.unsubscribeToken,
        row.calibrationId,
        row.heldForVerification,
        row.riskMarker,
        row.embeddingModel,
        row.embeddingCanonicalWeight,
      ]);
    }

    await client.query("COMMIT");
    return "committed";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
