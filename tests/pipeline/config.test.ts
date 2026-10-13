import { describe, expect, it } from "vitest";
import {
  classifyMatch,
  DEFAULT_VECTOR_MATCH_THRESHOLD,
  loadPipelineConfig,
  meetsThreshold,
  METERS_PER_MILE,
  milesToMeters,
  SIMILARITY_TOLERANCE,
} from "@/lib/pipeline/config";

describe("milesToMeters", () => {
  it("converts the spec's 100-mile radius to 160,934 m (spec §10)", () => {
    expect(milesToMeters(100)).toBe(160_934);
    expect(METERS_PER_MILE).toBe(1609.344);
  });
});

describe("classifyMatch — bands with VECTOR_MATCH_THRESHOLD = 0.78", () => {
  const bands = { highThreshold: 0.82, matchThreshold: 0.78 };

  it.each([
    [1, "high_priority"],
    [0.82, "high_priority"],
    [0.8199, "secondary_niche"],
    [0.8, "secondary_niche"],
    [0.78, "secondary_niche"],
    [0.7799, null],
    // Admitted by spec §3.1's old 0.65 floor, dropped now.
    [0.7, null],
    [0.65, null],
    [0, null],
    [-0.4, null],
  ])("score %s -> %s", (score, tier) => {
    expect(classifyMatch(score, bands)).toBe(tier);
  });

  it("treats float4 round-off at a boundary as meeting it", () => {
    // Measured: pgvector returns 0.8199999928474426 for a vector built at exactly 0.82.
    expect(classifyMatch(0.8199999928474426, bands)).toBe("high_priority");
    // At 0.78 it happens to round up (0.78000002); the symmetric case must pass too.
    expect(classifyMatch(0.78 - 3e-8, bands)).toBe("secondary_niche");
  });

  it("keeps the tolerance far below any meaningful score difference", () => {
    expect(SIMILARITY_TOLERANCE).toBeLessThanOrEqual(1e-6);
    expect(meetsThreshold(0.78 - 2 * SIMILARITY_TOLERANCE, 0.78)).toBe(false);
  });

  it("rejects NaN rather than letting it fall into a band", () => {
    expect(classifyMatch(Number.NaN, bands)).toBeNull();
  });
});

describe("loadPipelineConfig", () => {
  it("uses the spec defaults", () => {
    expect(loadPipelineConfig({})).toEqual({
      radiusMiles: 100,
      radiusMeters: 160_934,
      highThreshold: 0.82,
      matchThreshold: 0.78,
      maxResults: 25,
      copyConcurrency: 4,
      confidentialDisclosureMode: "asymmetric",
      policyNoticeMaxResults: 50,
      maskedBlurDegrees: 0.5,
      embeddingSpace: { model: "text-embedding-3-small", canonicalWeight: 0.7 },
      // No sender identity by default: nothing is queued until one is configured.
      outreachSender: null,
    });
  });

  it("pins VECTOR_MATCH_THRESHOLD to 0.78 by default (spec §10 test 3)", () => {
    expect(DEFAULT_VECTOR_MATCH_THRESHOLD).toBe(0.78);
    expect(loadPipelineConfig({}).matchThreshold).toBe(0.78);
  });

  it("reads overrides from the environment", () => {
    const config = loadPipelineConfig({ MATCH_RADIUS_MILES: "50", MATCH_HIGH_THRESHOLD: "0.5", VECTOR_MATCH_THRESHOLD: "0.3" });
    expect(config).toMatchObject({ radiusMiles: 50, radiusMeters: 80_467, highThreshold: 0.5, matchThreshold: 0.3 });
  });

  it("rejects a match threshold above the high-priority threshold", () => {
    expect(() => loadPipelineConfig({ MATCH_HIGH_THRESHOLD: "0.6", VECTOR_MATCH_THRESHOLD: "0.7" })).toThrow(
      /VECTOR_MATCH_THRESHOLD must be <= MATCH_HIGH_THRESHOLD/,
    );
  });

  it("refuses the retired MATCH_LOW_THRESHOLD instead of silently ignoring it", () => {
    expect(() => loadPipelineConfig({ MATCH_LOW_THRESHOLD: "0.65" })).toThrow(/renamed to VECTOR_MATCH_THRESHOLD/);
  });

  it("rejects nonsense values with a readable message", () => {
    expect(() => loadPipelineConfig({ MATCH_RADIUS_MILES: "-5" })).toThrow(/MATCH_RADIUS_MILES/);
    expect(() => loadPipelineConfig({ MATCH_MAX_RESULTS: "abc" })).toThrow(/MATCH_MAX_RESULTS/);
  });
});
