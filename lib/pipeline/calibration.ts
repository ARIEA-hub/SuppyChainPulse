/**
 * Match-threshold calibration — find the similarity cutoff that maximises F1 on labelled pairs.
 *
 * VECTOR_MATCH_THRESHOLD is only meaningful for the embedding model *and composition* it was fitted
 * on. Changing either (a new model, a different EMBEDDING_CANONICAL_WEIGHT) shifts the similarity
 * distribution, and a threshold carried over unchanged silently trades precision for recall or the
 * reverse. Re-run `calibrateThreshold` on scores produced by the production embedder whenever
 * either changes, and update the default in `lib/pipeline/config.ts` from its result.
 */
import { meetsThreshold } from "@/lib/pipeline/config";

export interface LabelledScore {
  score: number;
  /** True when a human judged this contractor a genuine fit for the need. */
  match: boolean;
}

export interface ThresholdMetrics {
  threshold: number;
  precision: number;
  recall: number;
  f1: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
}

export function metricsAtThreshold(samples: readonly LabelledScore[], threshold: number): ThresholdMetrics {
  let truePositives = 0;
  let falsePositives = 0;
  let falseNegatives = 0;
  for (const sample of samples) {
    const predicted = meetsThreshold(sample.score, threshold);
    if (predicted && sample.match) truePositives++;
    else if (predicted && !sample.match) falsePositives++;
    else if (!predicted && sample.match) falseNegatives++;
  }
  const precision = truePositives + falsePositives === 0 ? 0 : truePositives / (truePositives + falsePositives);
  const recall = truePositives + falseNegatives === 0 ? 0 : truePositives / (truePositives + falseNegatives);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { threshold, precision, recall, f1, truePositives, falsePositives, falseNegatives };
}

export interface Calibration extends ThresholdMetrics {
  /** Every cutoff in `(lowerExclusive, upperInclusive]` produces the same, maximal F1. */
  lowerExclusive: number;
  upperInclusive: number;
}

/**
 * The F1-maximising cutoff. Candidate cutoffs are the observed scores; among the best, the widest
 * optimal gap wins and the threshold returned is its midpoint — the max-margin choice, least likely to
 * flip a borderline pair when scores drift slightly.
 */
export function calibrateThreshold(samples: readonly LabelledScore[]): Calibration {
  if (!samples.some((sample) => sample.match)) throw new RangeError("calibration needs at least one positive pair");
  const scores = [...new Set(samples.map((sample) => sample.score))].sort((a, b) => b - a);

  let best: Calibration | null = null;
  for (let index = 0; index < scores.length; index++) {
    const cut = scores[index];
    const below = index + 1 < scores.length ? scores[index + 1] : -1;
    const metrics = metricsAtThreshold(samples, cut);
    const gap = cut - below;
    const bestGap = best ? best.upperInclusive - best.lowerExclusive : -Infinity;
    if (!best || metrics.f1 > best.f1 + 1e-12 || (Math.abs(metrics.f1 - best.f1) <= 1e-12 && gap > bestGap)) {
      best = { ...metrics, lowerExclusive: below, upperInclusive: cut };
    }
  }
  // `best` is set on the first iteration; the guard above ensures scores is non-empty.
  const result = best as Calibration;
  const threshold = (result.lowerExclusive + result.upperInclusive) / 2;
  return { ...metricsAtThreshold(samples, threshold), lowerExclusive: result.lowerExclusive, upperInclusive: result.upperInclusive };
}

/** True when `threshold` achieves the maximum attainable F1 on `samples`. */
export function isF1Optimal(samples: readonly LabelledScore[], threshold: number): boolean {
  return metricsAtThreshold(samples, threshold).f1 >= calibrateThreshold(samples).f1 - 1e-12;
}
