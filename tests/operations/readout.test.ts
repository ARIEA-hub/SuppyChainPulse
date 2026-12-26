/**
 * The three-audience readout.
 *
 * The rule that matters most: the plain view may change the words, never the verdict. A simple view
 * that reassures a reader about something the technical view calls blocked would be worse than no
 * view at all, so that equivalence is asserted directly rather than trusted.
 */
import { describe, expect, it } from "vitest";
import { severityFor, type HealthCheck, type HealthFinding, type HealthStatus } from "@/lib/operations/health";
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
      lapsed: 0,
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
    health: [],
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

  it("does not say everyone is cleared when clearances have lapsed", () => {
    // 7 active, 4 still valid, 3 whose last "clear" is older than the current list: in no other bucket.
    const readouts = buildReadouts(
      snapshot({ screening: { ...snapshot().screening, clearedContractors: 4, lapsed: 3 } }),
    );
    const item = readouts.plain.items.find((entry) => entry.id === "screening");
    expect(item?.severity).toBe("blocked");
    expect(item?.title).not.toMatch(/Everyone has passed/);
    expect(item?.title).toMatch(/3 companies' checks have expired/);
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

// -----------------------------------------------------------------------------------------------
// Silent-failure findings. The invariant above, extended to the checks that were added for the
// failures nobody is told about.
// -----------------------------------------------------------------------------------------------

const HEALTH_IDS = ["source-freshness", "stuck-deliveries", "complaint-rate"] as const;
const HEALTH_STATUSES: readonly HealthStatus[] = ["ok", "no_data", "attention", "blocked", "could_not_check"];

/** Facts shaped as each check produces them, for the status under test. */
function factsFor(id: (typeof HEALTH_IDS)[number], status: HealthStatus): unknown {
  if (status === "could_not_check") return null;
  if (id === "source-freshness") {
    const stale = status === "attention";
    return {
      staleAfterDays: 3,
      sources:
        status === "no_data"
          ? []
          : [
              {
                code: "US_FEDERAL_REGISTER",
                name: "United States Federal Register",
                lastSuccessAt: "2026-10-28T03:00:00Z",
                ageDays: stale ? 5 : 1,
                neverPolled: false,
                stale,
                lastError: stale ? "503 from the register" : null,
                consecutiveFailures: stale ? 3 : 0,
              },
            ],
    };
  }
  if (id === "stuck-deliveries") {
    const stuck = status === "attention";
    return { thresholdMinutes: 15, count: stuck ? 2 : 0, oldestMinutes: stuck ? 180 : 0, deliveryIds: stuck ? ["a", "b"] : [] };
  }
  const none = status === "no_data";
  return {
    windowDays: 30,
    sent: none ? 0 : 1000,
    complaints: status === "blocked" ? 3 : status === "attention" ? 1 : 0,
    hardBounces: 0,
    complaintRate: none ? null : status === "blocked" ? 0.003 : status === "attention" ? 0.001 : 0,
    bounceRate: none ? null : 0,
    oneComplaintRate: none ? null : 0.001,
    driver: status === "blocked" || status === "attention" ? "complaints" : null,
    bounceAttentionRate: 0.02,
    bounceLimitRate: 0.05,
  };
}

const finding = (id: (typeof HEALTH_IDS)[number], status: HealthStatus): HealthFinding => ({
  id,
  status,
  severity: severityFor(status),
  facts: factsFor(id, status),
  error: status === "could_not_check" ? "connect ECONNREFUSED 127.0.0.1:5432" : null,
});

const withHealth = (findings: HealthFinding[]) => snapshot({ health: findings });

describe("health findings share severity across all three modes", () => {
  for (const id of HEALTH_IDS) {
    for (const status of HEALTH_STATUSES) {
      it(`${id} / ${status}: same verdict everywhere, and it is the one severityFor decided`, () => {
        const readouts = buildReadouts(withHealth([finding(id, status)]));

        const expected = severityFor(status);
        expect(severityOf(readouts, "plain", id)).toBe(expected);
        expect(severityOf(readouts, "business", id)).toBe(expected);
        expect(severityOf(readouts, "technical", id)).toBe(expected);
      });
    }
  }

  it("never tells the plain reader everything is working while the technical one sees a problem", () => {
    for (const status of ["attention", "blocked", "could_not_check"] as const) {
      const readouts = buildReadouts(withHealth([finding("complaint-rate", status)]));

      expect(readouts.plain.headline).not.toBe("Everything is working");
      expect(readouts.business.headline).not.toBe("All gates clear");
      expect(readouts.technical.headline).not.toMatch(/^OK — \d+ matches/);
    }
  });

  it("leads with the blocker when the complaint rate has hit the limit", () => {
    const readouts = buildReadouts(withHealth([finding("complaint-rate", "blocked")]));

    expect(readouts.plain.headline).toMatch(/Nothing can be sent yet/);
    expect(readouts.business.headline).toMatch(/Outreach halted/);
    expect(readouts.technical.headline).toMatch(/^BLOCKED/);
  });

  it("counts a check that could not run as something to look at, not as fine", () => {
    const readouts = buildReadouts(withHealth(HEALTH_IDS.map((id) => finding(id, "could_not_check"))));

    expect(readouts.plain.headline).toMatch(/3 things need a look/);
    for (const mode of READOUT_MODES) {
      for (const id of HEALTH_IDS) expect(severityOf(readouts, mode, id)).toBe("attention");
    }
  });

  it("keeps blocked ahead of attention ahead of ok with health items in the mix", () => {
    const readouts = buildReadouts(
      withHealth([finding("source-freshness", "ok"), finding("stuck-deliveries", "attention"), finding("complaint-rate", "blocked")]),
    );
    for (const mode of READOUT_MODES) {
      const ranks = readouts[mode].items.map((item) => ["blocked", "attention", "ok"].indexOf(item.severity));
      expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    }
  });
});

describe("health wording", () => {
  const allFindings = HEALTH_IDS.flatMap((id) => HEALTH_STATUSES.map((status) => finding(id, status)));

  it("keeps jargon out of the plain view", () => {
    // Same list as the existing plain-mode test, applied to every health wording in every status.
    for (const f of allFindings) {
      const item = buildReadouts(withHealth([f])).plain.items.find((entry) => entry.id === f.id);
      const text = `${item?.title} ${item?.detail} ${item?.action ?? ""}`;
      for (const jargon of ["embedding", "cosine", "F1", "OFAC", "CAN-SPAM", "threshold", "match_tier", "SQL", "API", "idempotency", "job_heartbeats"]) {
        expect(text, `${f.id}/${f.status} contains "${jargon}"`).not.toContain(jargon);
      }
    }
  });

  it("hands a shell command only to the technical reader", () => {
    for (const f of allFindings) {
      const readouts = buildReadouts(withHealth([f]));
      expect(readouts.plain.items.find((i) => i.id === f.id)?.command).toBeUndefined();
      expect(readouts.business.items.find((i) => i.id === f.id)?.command).toBeUndefined();
    }
    expect(buildReadouts(withHealth([finding("stuck-deliveries", "attention")])).technical.items.find((i) => i.id === "stuck-deliveries")?.command).toBe(
      "npm run outreach:send -- --stuck",
    );
  });

  it("says no data, and prints no rate, when nothing has been sent", () => {
    const readouts = buildReadouts(withHealth([finding("complaint-rate", "no_data")]));

    for (const mode of READOUT_MODES) {
      const item = readouts[mode].items.find((entry) => entry.id === "complaint-rate");
      // A rate with nothing under it is not zero. No fact carries a percentage in any view, and no
      // sentence reads as a measured 0.00%. (The technical view may state sent=0, which is a count.)
      expect(item?.facts.some((fact) => fact.value.includes("%")), mode).toBe(false);
      expect(`${item?.title} ${item?.detail}`, mode).not.toMatch(/0\.00%/);
    }
    expect(readouts.business.items.find((i) => i.id === "complaint-rate")?.title).toBe("Complaint rate: no data");
    expect(readouts.plain.items.find((i) => i.id === "complaint-rate")?.title).toMatch(/nothing to measure/);
  });

  it("shows a real zero as a real zero once mail has gone out", () => {
    const readouts = buildReadouts(withHealth([finding("complaint-rate", "ok")]));
    expect(readouts.business.items.find((i) => i.id === "complaint-rate")?.facts).toContainEqual({
      label: "Complaint rate",
      value: "0.00%",
    });
  });

  it("names Gmail's thresholds where a business or technical reader would want them", () => {
    const readouts = buildReadouts(withHealth([finding("complaint-rate", "blocked")]));
    expect(readouts.business.items.find((i) => i.id === "complaint-rate")?.detail).toMatch(/0\.10%/);
    expect(readouts.technical.items.find((i) => i.id === "complaint-rate")?.detail).toMatch(/0\.30%/);
  });

  it("never puts a recipient's address into a status display", () => {
    const readouts = buildReadouts(withHealth([finding("stuck-deliveries", "attention")]));
    for (const mode of READOUT_MODES) {
      const item = readouts[mode].items.find((entry) => entry.id === "stuck-deliveries");
      expect(JSON.stringify(item), mode).not.toMatch(/@/);
    }
  });

  it("carries the error to the readers who can use it, not the plain one", () => {
    const readouts = buildReadouts(withHealth([finding("source-freshness", "could_not_check")]));
    const text = (mode: ReadoutMode) => JSON.stringify(readouts[mode].items.find((i) => i.id === "source-freshness"));
    expect(text("technical")).toContain("ECONNREFUSED");
    expect(text("business")).toContain("ECONNREFUSED");
    expect(text("plain")).not.toContain("ECONNREFUSED");
    expect(readouts.plain.items.find((i) => i.id === "source-freshness")?.title).toMatch(/Couldn't check/);
  });
});

describe("the registry is the extension point", () => {
  it("shows a check added to the registry in all three views without touching the readout", () => {
    const wording = { title: "Backups are fresh", detail: "d", action: null, facts: [] };
    const extra: HealthCheck = {
      id: "example-added-check",
      label: "An example added check",
      evaluate: async () => ({ status: "ok", facts: {} }),
      describe: () => ({ plain: wording, business: wording, technical: wording }),
    };
    const added: HealthFinding = { id: "example-added-check", status: "blocked", severity: "blocked", facts: {}, error: null };

    const readouts = buildReadouts(withHealth([added]), [extra]);

    for (const mode of READOUT_MODES) {
      expect(readouts[mode].items.find((i) => i.id === "example-added-check")?.severity).toBe("blocked");
    }
  });
});
