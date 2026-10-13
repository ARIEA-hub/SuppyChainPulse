import { describe, expect, it } from "vitest";
import { MAX_EMBEDDED_RAW_CHARS } from "@/lib/embeddings/composite";
import {
  addTokens,
  describeCost,
  EMBEDDING_PRICE_PER_MILLION_TOKENS,
  estimateCompositeTokens,
  estimateCost,
  estimateTokens,
  ZERO_TOKENS,
} from "@/lib/embeddings/estimate";
import { createSyntheticEmbeddingProvider, syntheticVector, SYNTHETIC_MODEL } from "@/lib/embeddings/synthetic";
import { EMBEDDING_DIMENSIONS } from "@/lib/embeddings/provider";
import { cosineSimilarity } from "@/lib/embeddings/composite";

describe("estimateTokens", () => {
  it("brackets latin text at roughly 3-4 characters per token", () => {
    const text = "Liquid submersion cooling for a data centre".repeat(10); // 430 characters

    const { expected, upper } = estimateTokens(text);

    expect(expected).toBe(Math.ceil(text.length / 4));
    expect(upper).toBe(Math.ceil(text.length / 3));
    expect(upper).toBeGreaterThan(expected);
  });

  it("charges non-latin scripts far more per character", () => {
    const japanese = "液浸冷却システムの設置工事";

    const estimate = estimateTokens(japanese);

    // ~1 token per character, not ~0.25: this is why the raw-text cap is 8,000 characters.
    expect(estimate.expected).toBe(japanese.length);
    expect(estimate.upper).toBeGreaterThan(japanese.length);
  });

  it("is zero for empty text and additive", () => {
    expect(estimateTokens("")).toEqual({ expected: 0, upper: 0 });
    expect(addTokens({ expected: 3, upper: 5 }, ZERO_TOKENS)).toEqual({ expected: 3, upper: 5 });
  });
});

describe("estimateCompositeTokens", () => {
  it("counts only the raw text that would actually be sent", () => {
    const long = "a".repeat(MAX_EMBEDDED_RAW_CHARS * 3);

    const capped = estimateCompositeTokens("", long);
    const atCap = estimateCompositeTokens("", "a".repeat(MAX_EMBEDDED_RAW_CHARS));

    expect(capped).toEqual(atCap);
  });

  it("adds the canonical side to the raw side", () => {
    const composite = estimateCompositeTokens("Trade category: HVAC. NAICS 238220.", "rooftop units");

    expect(composite.expected).toBe(
      estimateTokens("Trade category: HVAC. NAICS 238220.").expected + estimateTokens("rooftop units").expected,
    );
  });
});

describe("estimateCost", () => {
  it("prices the upper bound at the published rate", () => {
    const cost = estimateCost({ expected: 500_000, upper: 1_000_000 }, "text-embedding-3-small");

    expect(EMBEDDING_PRICE_PER_MILLION_TOKENS["text-embedding-3-small"]).toBe(0.02);
    expect(cost.upperCostUsd).toBeCloseTo(0.02, 10);
    expect(describeCost(cost)).toBe("$0.02 (<= 1,000,000 tokens at $0.02/1M)");
  });

  it("says so rather than guessing when a model has no recorded price", () => {
    const cost = estimateCost({ expected: 10, upper: 20 }, "some-future-model");

    expect(cost.upperCostUsd).toBeNull();
    expect(describeCost(cost)).toMatch(/no price recorded for some-future-model/);
  });

  it("does not round a real cost down to zero dollars", () => {
    expect(describeCost(estimateCost({ expected: 1, upper: 2_000 }, "text-embedding-3-small"))).toMatch(/under \$0.0001/);
  });
});

describe("synthetic embedding provider", () => {
  it("is deterministic, unit-length and the right shape", async () => {
    const provider = createSyntheticEmbeddingProvider();
    const [first, second] = await provider.embed(["switchgear installation", "switchgear installation"]);

    expect(provider.model).toBe(SYNTHETIC_MODEL);
    expect(first).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(first).toEqual(second);
    expect(Math.hypot(...first)).toBeCloseTo(1, 12);
  });

  it("scores shared vocabulary above unrelated vocabulary", async () => {
    const shared = cosineSimilarity(syntheticVector("rooftop unit replacement"), syntheticVector("replacement rooftop unit"));
    const unrelated = cosineSimilarity(syntheticVector("rooftop unit replacement"), syntheticVector("bookkeeping payroll"));

    expect(shared).toBeGreaterThan(unrelated);
  });

  it("returns a unit vector even for text with no words at all", () => {
    expect(Math.hypot(...syntheticVector("   —  "))).toBeCloseTo(1, 12);
  });
});
