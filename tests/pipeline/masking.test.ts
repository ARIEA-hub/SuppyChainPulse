import { describe, expect, it } from "vitest";
import {
  bandDistance,
  blurCoordinates,
  bucketBudget,
  buildMaskedPayload,
  CONFIDENTIAL_ALIAS,
  CONFIDENTIAL_ENTITY_LABEL,
  DEFAULT_BLUR_DEGREES,
} from "@/lib/pipeline/masking";
import { COLUMBUS } from "../helpers/db";

describe("bucketBudget", () => {
  it.each([
    [500_000, "under $1M"],
    [999_999, "under $1M"],
    [1_000_000, "$1M–$5M"],
    [12_500_000, "$5M–$25M"],
    [80_000_000, "$25M–$100M"],
    [500_000_000, "$100M–$1B"],
    [2_000_000_000, "over $1B"],
  ])("maps %s to %s", (amount, expected) => {
    expect(bucketBudget(amount)).toBe(expected);
  });

  it("never reveals the exact figure", () => {
    expect(bucketBudget(12_487_311)).not.toContain("487");
  });

  it("marks a non-USD amount as an equivalent rather than silently converting", () => {
    expect(bucketBudget(12_500_000, "EUR")).toBe("$5M–$25M (EUR equivalent)");
  });
});

describe("bandDistance", () => {
  it.each([
    [3, "within 25 miles of your service area"],
    [25, "within 25 miles of your service area"],
    [40, "within 50 miles of your service area"],
    [95, "within 100 miles of your service area"],
  ])("maps %s miles to %s", (miles, expected) => {
    expect(bandDistance(miles, 100)).toBe(expected);
  });

  it("is expressed relative to the recipient, never as a place", () => {
    expect(bandDistance(12, 100)).toContain("your service area");
    expect(bandDistance(12, 100)).not.toMatch(/\d+ miles from|north|south|Columbus/i);
  });
});

describe("blurCoordinates", () => {
  it("snaps to the configured grid rather than returning the true point", () => {
    const blurred = blurCoordinates(COLUMBUS.lat, COLUMBUS.lng);

    expect(blurred.latitude).not.toBe(COLUMBUS.lat);
    expect(blurred.latitude % DEFAULT_BLUR_DEGREES).toBeCloseTo(0, 9);
    expect(blurred.longitude % DEFAULT_BLUR_DEGREES).toBeCloseTo(0, 9);
    expect(blurred.label).toBe(CONFIDENTIAL_ENTITY_LABEL);
  });

  it("is deterministic, so repeated views cannot be averaged back to the true point", () => {
    const first = blurCoordinates(COLUMBUS.lat, COLUMBUS.lng);
    const second = blurCoordinates(COLUMBUS.lat, COLUMBUS.lng);

    expect(first).toEqual(second);
  });

  it("maps every point in a cell to the same centre", () => {
    const a = blurCoordinates(39.9612, -82.9988);
    const b = blurCoordinates(40.05, -83.05);

    expect(a.latitude).toBe(b.latitude);
    expect(a.longitude).toBe(b.longitude);
  });

  it("reports a buffer that actually contains the true point", () => {
    for (const [lat, lng] of [
      [39.9612, -82.9988],
      [-33.8688, 151.2093],
      [64.1466, -21.9426],
      [0.3476, 32.5825],
    ] as const) {
      const blurred = blurCoordinates(lat, lng);
      const milesPerDegreeLat = 69.047;
      const dLat = (blurred.latitude - lat) * milesPerDegreeLat;
      const dLon = (blurred.longitude - lng) * milesPerDegreeLat * Math.cos((lat * Math.PI) / 180);
      expect(Math.hypot(dLat, dLon)).toBeLessThanOrEqual(blurred.bufferMiles + 1e-6);
    }
  });

  it("widens the buffer for a coarser grid", () => {
    const fine = blurCoordinates(COLUMBUS.lat, COLUMBUS.lng, 0.25);
    const coarse = blurCoordinates(COLUMBUS.lat, COLUMBUS.lng, 2);

    expect(coarse.bufferMiles).toBeGreaterThan(fine.bufferMiles);
  });
});

describe("buildMaskedPayload", () => {
  const input = {
    companyName: "Buckeye Cooling Systems",
    trade: "liquid_cooling",
    pillar: "ai_chips",
    budget: 12_500_000,
    currency: "USD",
    distanceMiles: 12.4,
    radiusMiles: 100,
  };

  it("produces only redacted fields", () => {
    const payload = buildMaskedPayload(input);

    expect(payload).toEqual({
      mode: "masked",
      companyName: "Buckeye Cooling Systems",
      trade: "liquid_cooling",
      alias: CONFIDENTIAL_ALIAS,
      sector: "ai chips",
      budgetBand: "$5M–$25M",
      proximity: "within 25 miles of your service area",
    });
  });

  it("serialises without any exact budget or distance", () => {
    const serialised = JSON.stringify(buildMaskedPayload(input));

    expect(serialised).not.toContain("12500000");
    expect(serialised).not.toContain("12.4");
  });
});
