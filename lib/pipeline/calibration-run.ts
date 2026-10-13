/**
 * Scoring the golden dataset through the production embedder, and turning the scores into a
 * threshold decision.
 *
 * This is the layer that can validate or overturn VECTOR_MATCH_THRESHOLD. `lib/pipeline/calibration.ts`
 * does the arithmetic on labelled scores; this module produces those scores the same way the pipeline
 * would — normalising the text to canonical trades and composing the canonical and raw vectors at the
 * configured weight — so the numbers belong to the same embedding space the matcher compares in.
 *
 * Each distinct text is embedded once and cached, because the golden set reuses needs across pairs;
 * on the current set that is about a third fewer calls than pair-by-pair embedding.
 */
import { composeTradeEmbedding, cosineSimilarity } from "@/lib/embeddings/composite";
import { addTokens, estimateCompositeTokens, ZERO_TOKENS, type TokenEstimate } from "@/lib/embeddings/estimate";
import type { EmbeddingProvider } from "@/lib/embeddings/provider";
import {
  calibrateThreshold,
  metricsAtThreshold,
  type Calibration,
  type LabelledScore,
  type ThresholdMetrics,
} from "@/lib/pipeline/calibration";
import { canonicalEmbeddingText, normalizeTradeText } from "@/lib/pipeline/normalizer";
import type { GoldenPair } from "@/lib/pipeline/golden-trade-pairs";

export interface ScoredPair {
  id: string;
  score: number;
  match: boolean;
  difficulty: GoldenPair["difficulty"];
  /** True when the configured threshold classifies this pair correctly. */
  correct: boolean;
}

/** Embeds one text the way ingestion would: canonical trade tags, weighted above the raw wording. */
export function createTextEmbedder(provider: EmbeddingProvider, canonicalWeight: number) {
  const cache = new Map<string, Promise<number[]>>();
  return (text: string): Promise<number[]> => {
    const cached = cache.get(text);
    if (cached) return cached;
    const pending = (async () => {
      const { categories } = normalizeTradeText(text);
      const { vector } = await composeTradeEmbedding(
        provider,
        { canonicalText: canonicalEmbeddingText(categories), rawText: text },
        canonicalWeight,
      );
      return vector;
    })();
    cache.set(text, pending);
    return pending;
  };
}

/** What embedding the golden set would cost, before any of it is embedded. */
export function estimateGoldenTokens(pairs: readonly GoldenPair[]): TokenEstimate {
  const texts = new Set(pairs.flatMap((pair) => [pair.need, pair.capability]));
  let total = ZERO_TOKENS;
  for (const text of texts) {
    const { categories } = normalizeTradeText(text);
    total = addTokens(total, estimateCompositeTokens(canonicalEmbeddingText(categories), text));
  }
  return total;
}

export async function scoreGoldenPairs(
  provider: EmbeddingProvider,
  canonicalWeight: number,
  pairs: readonly GoldenPair[],
  configuredThreshold: number,
): Promise<ScoredPair[]> {
  const embed = createTextEmbedder(provider, canonicalWeight);
  const scored: ScoredPair[] = [];
  for (const pair of pairs) {
    const [need, capability] = await Promise.all([embed(pair.need), embed(pair.capability)]);
    const score = cosineSimilarity(need, capability);
    scored.push({
      id: pair.id,
      score,
      match: pair.match,
      difficulty: pair.difficulty,
      correct: score >= configuredThreshold === pair.match,
    });
  }
  return scored;
}

export interface CalibrationReport {
  generatedAt: string;
  model: string;
  canonicalWeight: number;
  configuredThreshold: number;
  pairs: number;
  /** How the configured threshold performs. */
  configured: ThresholdMetrics;
  /** The F1-optimal threshold on these scores. */
  optimum: Calibration;
  /** Configured-threshold metrics on the hard negatives/positives alone, where the cutoff is decided. */
  configuredOnHardPairs: ThresholdMetrics;
  /** Highest-scoring negative and lowest-scoring positive: the band the cutoff must fall in. */
  separation: { highestNegative: ScoredPair | null; lowestPositive: ScoredPair | null };
  /** True when the configured threshold is within `tolerance` F1 of the optimum. */
  verdict: "keep" | "recalibrate";
  scores: ScoredPair[];
}

export const DEFAULT_F1_TOLERANCE = 0.05;

export function buildCalibrationReport(
  scored: readonly ScoredPair[],
  options: { model: string; canonicalWeight: number; configuredThreshold: number; tolerance?: number },
): CalibrationReport {
  const tolerance = options.tolerance ?? DEFAULT_F1_TOLERANCE;
  const labelled: LabelledScore[] = scored.map((pair) => ({ score: pair.score, match: pair.match }));
  const hard: LabelledScore[] = scored
    .filter((pair) => pair.difficulty === "hard")
    .map((pair) => ({ score: pair.score, match: pair.match }));
  const configured = metricsAtThreshold(labelled, options.configuredThreshold);
  const optimum = calibrateThreshold(labelled);
  const negatives = scored.filter((pair) => !pair.match).sort((a, b) => b.score - a.score);
  const positives = scored.filter((pair) => pair.match).sort((a, b) => a.score - b.score);

  return {
    generatedAt: new Date().toISOString(),
    model: options.model,
    canonicalWeight: options.canonicalWeight,
    configuredThreshold: options.configuredThreshold,
    pairs: scored.length,
    configured,
    optimum,
    configuredOnHardPairs: metricsAtThreshold(hard, options.configuredThreshold),
    separation: { highestNegative: negatives[0] ?? null, lowestPositive: positives[0] ?? null },
    verdict: configured.f1 >= optimum.f1 - tolerance ? "keep" : "recalibrate",
    scores: [...scored].sort((a, b) => b.score - a.score),
  };
}
