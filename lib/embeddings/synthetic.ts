/**
 * A deterministic, offline embedding provider: hashed bag of words, unit length.
 *
 * It exists so the machinery around the real model — the re-embedding runner, the calibration
 * harness, the demo pipeline — can be exercised end to end without an API key or a bill. Similarity
 * between two of its vectors reflects shared vocabulary (plus the canonical trade tags the composite
 * embedder prepends), which is enough to tell "the pipeline works" from "the pipeline is broken".
 *
 * It is NOT a model. Scores from it carry no semantic meaning: synonyms look unrelated, and no
 * threshold may be calibrated against it. Its model name is `synthetic-demo`, matching the seed
 * data, so vectors it writes are quarantined in their own embedding space and the matcher's space
 * guard will never compare them with real ones.
 */
import { EMBEDDING_DIMENSIONS, type EmbeddingProvider } from "@/lib/embeddings/provider";

export const SYNTHETIC_MODEL = "synthetic-demo";

/** FNV-1a, 32-bit. Small, fast, and stable across runs and platforms. */
function hash(word: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < word.length; index++) {
    value ^= word.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value;
}

export function syntheticVector(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const word of words) {
    const index = hash(word) % EMBEDDING_DIMENSIONS;
    // Sign from a second hash so unrelated vocabularies cancel rather than always correlating.
    vector[index] += hash(`${word}#sign`) % 2 === 0 ? 1 : -1;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) {
    // Empty or symbol-only text: a fixed basis vector keeps the result unit-length and deterministic.
    vector[0] = 1;
    return vector;
  }
  return vector.map((value) => value / norm);
}

export function createSyntheticEmbeddingProvider(model: string = SYNTHETIC_MODEL): EmbeddingProvider {
  return {
    model,
    dimensions: EMBEDDING_DIMENSIONS,
    async embed(texts) {
      return texts.map(syntheticVector);
    },
  };
}
