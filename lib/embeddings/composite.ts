/**
 * Composite trade embeddings: canonical tags weighted above raw text.
 *
 *     v = unit( w * unit(e_canonical) + (1 - w) * unit(e_raw) ),   w > 0.5
 *
 * Weighting at the vector level, rather than by repeating tag words inside one prompt, makes `w` a
 * real, tunable quantity instead of a model-dependent side effect. Both texts go out in one API
 * request.
 *
 * Consequences worth knowing before tuning:
 *   - Two profiles with the same category set share an identical `e_canonical` (the canonical text
 *     is deterministic), so their similarity is pulled toward 1 however differently the raw text
 *     is worded. That is the intended correction for slang.
 *   - The same pull reduces discrimination *within* a category — a residential plumber and an
 *     industrial pipefitter look closer than their raw text alone would suggest.
 *   - It changes the similarity distribution. A match threshold calibrated on raw-text embeddings
 *     does not transfer; recalibrate with `lib/pipeline/calibration.ts` on composite vectors.
 *   - Both sides of a comparison must be embedded this way. `ingestSignal` and `profileContractor`
 *     share this function for that reason.
 */
import { EmbeddingError, type EmbeddingProvider } from "@/lib/embeddings/provider";

export type Composition = "weighted" | "canonical_only" | "raw_only";

/**
 * Longest raw text sent for embedding. OpenAI embedding inputs are limited to 8,192 tokens and an
 * over-long input is rejected outright (HTTP 400), which would drop the signal. 8,000 characters stays
 * under that even at ~1 token per character (Japanese, Korean — sources spec §5 names). Only the
 * embedded copy is cut: trade normalisation reads the full text, and `raw_signal_text` keeps all of it.
 */
export const MAX_EMBEDDED_RAW_CHARS = 8_000;

export interface CompositeEmbedding {
  vector: number[];
  composition: Composition;
  /** The canonical weight actually applied (0 when there were no canonical tags). */
  canonicalWeight: number;
  /** True when the raw text exceeded MAX_EMBEDDED_RAW_CHARS and only its head was embedded. */
  rawTextTruncated: boolean;
}

function unit(vector: readonly number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0 || !Number.isFinite(norm)) {
    throw new EmbeddingError("Cannot normalise a zero-magnitude embedding", false);
  }
  return vector.map((value) => value / norm);
}

export async function composeTradeEmbedding(
  provider: EmbeddingProvider,
  input: { canonicalText: string; rawText: string },
  canonicalWeight: number,
): Promise<CompositeEmbedding> {
  if (!(canonicalWeight > 0.5 && canonicalWeight <= 1)) {
    throw new RangeError("canonicalWeight must be in (0.5, 1] so canonical tags outweigh raw text");
  }
  const canonical = input.canonicalText.trim();
  const fullRaw = input.rawText.trim();
  const rawTextTruncated = fullRaw.length > MAX_EMBEDDED_RAW_CHARS;
  const raw = rawTextTruncated ? fullRaw.slice(0, MAX_EMBEDDED_RAW_CHARS) : fullRaw;
  if (!canonical && !raw) throw new EmbeddingError("Nothing to embed: both canonical and raw text are empty", false);

  if (!canonical) {
    const [rawVector] = await provider.embed([raw]);
    return { vector: unit(rawVector), composition: "raw_only", canonicalWeight: 0, rawTextTruncated };
  }
  if (!raw) {
    const [canonicalVector] = await provider.embed([canonical]);
    return { vector: unit(canonicalVector), composition: "canonical_only", canonicalWeight: 1, rawTextTruncated };
  }

  const [canonicalVector, rawVector] = await provider.embed([canonical, raw]);
  const c = unit(canonicalVector);
  const r = unit(rawVector);
  const blended = c.map((value, index) => canonicalWeight * value + (1 - canonicalWeight) * r[index]);
  return { vector: unit(blended), composition: "weighted", canonicalWeight, rawTextTruncated };
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) throw new RangeError("vectors must have equal length");
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index++) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** pgvector literal. */
export function toPgVector(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}
