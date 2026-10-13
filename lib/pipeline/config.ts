import { z } from "zod";
import { loadEmbeddingConfig } from "@/lib/embeddings/provider";
import type { EmbeddingSpace } from "@/lib/embeddings/provenance";
import { formatIssues } from "@/lib/env";
import { loadOutreachSender, type OutreachSender } from "@/lib/outreach/compliance";
import type { MatchTier } from "@/lib/pipeline/types";

export const METERS_PER_MILE = 1609.344;

/**
 * Comparison tolerance for similarity thresholds. pgvector stores components as float4, so a vector
 * built at exactly 0.82 comes back as 0.8199999928 and one at 0.65 as 0.6499999955 — both of which a
 * bare `>=` rejects. Scores closer than this to a threshold are indistinguishable from it at float4
 * precision and are treated as meeting it. Applied identically in SQL and in `classifyMatch`.
 */
export const SIMILARITY_TOLERANCE = 1e-6;

/** Default match floor (§10 test 3), set at the F1-maximising point supplied by the spec owner. */
export const DEFAULT_VECTOR_MATCH_THRESHOLD = 0.78;

const pipelineEnvSchema = z
  .object({
    /** Spec §7.1: 100-mile vector radius. */
    MATCH_RADIUS_MILES: z.coerce.number().positive().max(1000).default(100),
    /** Spec §3.1: >= 0.82 is High-Priority Direct Dispatch. */
    MATCH_HIGH_THRESHOLD: z.coerce.number().min(-1).max(1).default(0.82),
    /**
     * Hard floor: similarity below this is dropped (§10 test 3). Replaces spec §3.1's 0.65, so the
     * Secondary Niche band narrows from [0.65, 0.82) to [0.78, 0.82). The value is only meaningful
     * for the embedding model and composition it was calibrated against — recalibrate with
     * `lib/pipeline/calibration.ts` whenever either changes.
     */
    VECTOR_MATCH_THRESHOLD: z.coerce.number().min(-1).max(1).default(DEFAULT_VECTOR_MATCH_THRESHOLD),
    MATCH_MAX_RESULTS: z.coerce.number().int().min(1).max(500).default(25),
    /** Parallel LLM calls while generating outreach copy for one signal. */
    COPY_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
    /**
     * How a signal with `project_visibility_state = false` is handled.
     *   asymmetric — masked targeted routing plus policy-only notices (the current decision);
     *   halt       — the Phase 1 behaviour: no outbound matching at all.
     * `halt` is kept as an operational kill switch: if masked copy is ever found to leak, this
     * reverts the behaviour with one environment variable and no deploy.
     */
    CONFIDENTIAL_DISCLOSURE_MODE: z.enum(["asymmetric", "halt"]).default("asymmetric"),
    /** Cap on regulatory notices generated per signal, since policy scope is not radius-bound. */
    POLICY_NOTICE_MAX_RESULTS: z.coerce.number().int().min(0).max(500).default(50),
    /** Grid, in degrees, that confidential coordinates are snapped to before any view renders them. */
    MASKED_BLUR_DEGREES: z.coerce.number().min(0.05).max(5).default(0.5),
  })
  .refine((env) => env.VECTOR_MATCH_THRESHOLD <= env.MATCH_HIGH_THRESHOLD, {
    message: "VECTOR_MATCH_THRESHOLD must be <= MATCH_HIGH_THRESHOLD",
    path: ["VECTOR_MATCH_THRESHOLD"],
  });

export interface PipelineConfig {
  radiusMiles: number;
  /** Radius in meters — the unit PostGIS ST_DWithin uses for GEOGRAPHY. 100 mi -> 160,934 m (spec §10). */
  radiusMeters: number;
  highThreshold: number;
  /** Floor below which a match is dropped (VECTOR_MATCH_THRESHOLD). */
  matchThreshold: number;
  maxResults: number;
  copyConcurrency: number;
  confidentialDisclosureMode: "asymmetric" | "halt";
  policyNoticeMaxResults: number;
  maskedBlurDegrees: number;
  /**
   * The embedding space vectors must belong to before they are compared (EMBEDDING_MODEL +
   * EMBEDDING_CANONICAL_WEIGHT) — the same one the ingestion worker and re-embedding runner write.
   */
  embeddingSpace: EmbeddingSpace;
  /**
   * Who outreach is from: legal name, postal address and the public URL unsubscribe links point at
   * (OUTREACH_SENDER_LEGAL_NAME, OUTREACH_SENDER_POSTAL_ADDRESS, OUTREACH_PUBLIC_BASE_URL). `null`
   * when unset, in which case nothing is queued: a message without a working footer cannot be sent.
   */
  outreachSender: OutreachSender | null;
}

export function milesToMeters(miles: number): number {
  return Math.round(miles * METERS_PER_MILE);
}

export function loadPipelineConfig(source: Readonly<Record<string, string | undefined>> = process.env): PipelineConfig {
  // Renamed, not aliased: silently ignoring an old MATCH_LOW_THRESHOLD=0.65 in someone's .env would
  // leave them believing the floor is 0.65 while 0.78 is enforced.
  if (source.MATCH_LOW_THRESHOLD !== undefined) {
    throw new Error(
      "Invalid pipeline configuration:\n  - MATCH_LOW_THRESHOLD: renamed to VECTOR_MATCH_THRESHOLD; set that instead",
    );
  }
  const parsed = pipelineEnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid pipeline configuration:\n${formatIssues(parsed.error)}`);
  }
  const env = parsed.data;
  const embedding = loadEmbeddingConfig(source);
  return {
    radiusMiles: env.MATCH_RADIUS_MILES,
    radiusMeters: milesToMeters(env.MATCH_RADIUS_MILES),
    highThreshold: env.MATCH_HIGH_THRESHOLD,
    matchThreshold: env.VECTOR_MATCH_THRESHOLD,
    maxResults: env.MATCH_MAX_RESULTS,
    copyConcurrency: env.COPY_CONCURRENCY,
    confidentialDisclosureMode: env.CONFIDENTIAL_DISCLOSURE_MODE,
    policyNoticeMaxResults: env.POLICY_NOTICE_MAX_RESULTS,
    maskedBlurDegrees: env.MASKED_BLUR_DEGREES,
    embeddingSpace: { model: embedding.model, canonicalWeight: embedding.canonicalWeight },
    outreachSender: loadOutreachSender(source),
  };
}

/** True when `score` meets `threshold` at float4 precision. */
export function meetsThreshold(score: number, threshold: number): boolean {
  return score >= threshold - SIMILARITY_TOLERANCE;
}

/** Map a cosine similarity onto the match bands. `null` means Rejected / Out of Scope. */
export function classifyMatch(
  cosineSimilarity: number,
  config: Pick<PipelineConfig, "highThreshold" | "matchThreshold">,
): MatchTier | null {
  if (Number.isNaN(cosineSimilarity)) return null;
  if (meetsThreshold(cosineSimilarity, config.highThreshold)) return "high_priority";
  if (meetsThreshold(cosineSimilarity, config.matchThreshold)) return "secondary_niche";
  return null;
}
