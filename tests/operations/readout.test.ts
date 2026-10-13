/**
 * The three-audience readout.
 *
 * The rule that matters most: the plain view may change the words, never the verdict. A simple view
 * that reassures a reader about something the technical view calls blocked would be worse than no
 * view at all, so that equivalence is asserted directly rather than trusted.
 */
import { describe, expect, it } from "vitest";
import { buildReadouts, isReadoutMode, READOUT_MODES, type ReadoutMode } from "@/lib/operations/readout";
import type { OperationsSnapshot } from "@/lib/operations/snapshot";

function snapshot(overrides: Partial<OperationsSnapshot> = {}): OperationsSnapshot {
  return {
    takenAt: new Date("2026-10-13T12:00:00Z"),
    activeSpace: { model: "text-embedding-3-small", canonicalWeight: 0.7 },
    matches: {
      total: 10,
      detected: 4,
      outreachQueued: 6,
      outreachSent: 0,
      suppressed: 0,
      highPriority: 6,
      secondaryNiche: 4,
      heldForVerification: 0,
      outsideActiveSpace: 0,
      awaitingVerification: 0,
    },
    screening: {
      lists: [
        {
          listSource: "OFAC_SDN",
          publishedAt: new Date("2026-10-12T06:00:00Z"),
          retrievedAt: new Date("2026-10-13T06:00:00Z"),
          recordCount: 12873,
          ageHours: 6,
        },
      ],
      staleLists: [],
      activeContractors: 7,
      clearedContractors: 7,
      blockedContractors: 0,
      reviewContractors: 0,
      neverScreened: 0,
    },
    hazards: { activeZones: 0, lanesTotal: 6, lanesWithGeometry: 6, lanesFlagged: 0, nodesInZone: 0 },
    outreach: { senderConfigured: true, suppressedAddresses: 0, consentRecords: 2 },
    calibration: {
      status: "aligned",
      configuredThreshold: 0.78,
      active: {
        id: "1fc96902-063e-4a40-9dcd-133b0520278b",
        createdAt: new Date("2026-10-13T10:00:00Z"),
        embeddingModel: "text-embedding-3-small",
        embeddingCanonicalWeight: 0.7,
        pairs: 53,
        hardPairs: 40,
        configuredThreshold: 0.78,
        configuredF1: 0.881,
        optimumThreshold: 0.7847,
        optimumF1: 0.897,
        optimumLowerExclusive: 0.7814,
        optimumUpperInclusive: 0.7881,
        verdict: "keep",
        status: "approved",
        approvedBy: "Amit",
        approvedAt: new Date("2026-10-13T11:00:00Z"),
        supersededAt: null,
        note: null,
      },
    },
    ...overrides,
  };
}

const severityOf = (readouts: ReturnType<typeof buildReadouts>, mode: ReadoutMode, id: string) =>
  readouts[mode].items.find((item) => item.id === id)?.severity;

describe("severity is shared across all three modes", () => {
  it("never tells the plain reader something is fine when the technical view says blocked", () => {
    const readouts = buildReadouts(
      snapshot({
        outreach: { senderConfigured: false, suppressedAddresses: 0, consentRecords: 0 },
        screening: { ...snapshot().screening, lists: [], neverScreened: 7, clearedContractors: 0 },
      }),
    );

    for (const id of ["screening", "sender"]) {
      expect(severityOf(readouts, "plain", id)).toBe("blocked");
      expect(severityOf(readouts, "business", id)).toBe("blocked");
      expect(severityOf(readouts, "technical", id)).toBe("blocked");
    }
  });

  it("agrees on every item for any snapshot shape", () => {
    const cases = [
      snapshot(),
      snapshot({ matches: { ...snapshot().matches, outsideActiveSpace: 3, awaitingVerification: 2, heldForVerification: 1 } }),
      snapshot({ calibration: { ...snapshot().calibration, status: "drifted" } }),
      snapshot({ hazards: { activeZones: 2, lanesTotal: 6, lanesWithGeometry: 2, lanesFlagged: 1, nodesInZone: 3 } }),
    ];

    for (const state of cases) {
      const readouts = buildReadouts(state);
      for (const item of readouts.plain.items) {
        expect(severityOf(readouts, "business", item.id)).toBe(item.severity);
        expect(severityOf(readouts, "technical", item.id)).toBe(item.severity);
      }
    }
  });

  it("orders blocked first, then attention, then ok, in every mode", () => {
    const readouts = buildReadouts(
      snapshot({
        outreach: { senderConfigured: false, suppressedAddresses: 0, consentRecords: 0 },
        matches: { ...snapshot().matches, outsideActiveSpace: 2 },
      }),
    );

    for (const mode of READOUT_MODES) {
      const ranks = readouts[mode].items.map((item) => ["blocked", "attention", "ok"].indexOf(item.severity));
      expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    }
  });
});

describe("plain mode", () => {
  it("avoids jargon in its titles", () => {
    const readouts = buildReadouts(
      snapshot({
        screening: { ...snapshot().screening, lists: [], neverScreened: 7, clearedContractors: 0 },
        matches: { ...snapshot().matches, outsideActiveSpace: 3, awaitingVerification: 2 },
      }),
    );

    const text = readouts.plain.items.map((item) => `${item.title} ${item.detail}`).join(" ");
    for (const jargon of ["embedding", "cosine", "F1", "OFAC", "CAN-SPAM", "threshold", "match_tier", "SQL", "API"]) {
      expect(text).not.toContain(jargon);
    }
  });

  it("never hands a non-specialist a shell command", () => {
    const readouts = buildReadouts(snapshot({ screening: { ...snapshot().screening, lists: [], neverScreened: 7 } }));

    expect(readouts.plain.items.every((item) => item.command === undefined)).toBe(true);
    expect(readouts.business.items.every((item) => item.command === undefined)).toBe(true);
    // Only the technical reader gets something runnable.
    expect(readouts.technical.items.some((item) => item.command !== undefined)).toBe(true);
  });

  it("explains a hold in terms of the mistake it prevents", () => {
    const readouts = buildReadouts(
      snapshot({ matches: { ...snapshot().matches, heldForVerification: 1, awaitingVerification: 1 } }),
    );

    const item = readouts.plain.items.find((entry) => entry.id === "verification");
    expect(item?.detail).toMatch(/home or consumer work/);
    expect(item?.detail).toMatch(/rather than contacting them by mistake/);
  });
  it("does not show a reassuring cleared count when no list is loaded", () => {
    const readouts = buildReadouts(
      snapshot({ screening: { ...snapshot().screening, lists: [], clearedContractors: 7 } }),
    );

    const item = readouts.plain.items.find((entry) => entry.id === "screening");
    // "Cleared: 7" against an empty list is the most misleading number the page could print.
    expect(item?.facts.some((fact) => fact.label === "Checked and cleared")).toBe(false);
    expect(item?.facts).toContainEqual({ label: "Checked against the government list", value: "None of them" });
  });
});

describe("technical mode", () => {
  it("names the identifiers and the exact state", () => {
    const readouts = buildReadouts(snapshot({ matches: { ...snapshot().matches, outsideActiveSpace: 3 } }));

    const calibration = readouts.technical.items.find((item) => item.id === "calibration");
    expect(calibration?.detail).toContain("1fc96902-063e-4a40-9dcd-133b0520278b");
    expect(calibration?.detail).toContain("approved_by=Amit");

    const space = readouts.technical.items.find((item) => item.id === "embedding-space");
    expect(space?.title).toBe("matches_outside_space: 3");
  });

  it("summarises machine-readably", () => {
    expect(buildReadouts(snapshot()).technical.summary).toMatch(/matches=10 detected=4 queued=6/);
  });
});

describe("headline", () => {
  it("leads with the blocker when outreach cannot run", () => {
    const readouts = buildReadouts(
      snapshot({ outreach: { senderConfigured: false, suppressedAddresses: 0, consentRecords: 0 } }),
    );

    expect(readouts.plain.headline).toMatch(/Nothing can be sent yet/);
    expect(readouts.business.headline).toMatch(/Outreach halted/);
    expect(readouts.technical.headline).toMatch(/^BLOCKED/);
  });

  it("says so plainly when everything passes", () => {
    const readouts = buildReadouts(snapshot());

    expect(readouts.plain.headline).toBe("Everything is working");
    expect(readouts.business.headline).toBe("All gates clear");
  });
});

describe("isReadoutMode", () => {
  it("accepts the three modes and rejects anything else", () => {
    expect(READOUT_MODES.every(isReadoutMode)).toBe(true);
    expect(isReadoutMode("admin")).toBe(false);
    expect(isReadoutMode(undefined)).toBe(false);
  });
});
