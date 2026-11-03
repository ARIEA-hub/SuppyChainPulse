/**
 * Silent-failure checks, without a database.
 *
 * What matters here is not the arithmetic but three promises: severity has exactly one source, a
 * check that cannot run is never mistaken for one that passed, and a rate with nothing under it is
 * never printed as zero.
 */
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  describeFinding,
  exitCodeFor,
  GMAIL_SPAM_RATE_LIMIT,
  GMAIL_SPAM_RATE_RECOMMENDED,
  HEALTH_CHECKS,
  HEALTH_EXIT,
  loadHealthConfig,
  runHealthChecks,
  severityFor,
  type HealthCheck,
  type HealthConfig,
  type HealthFinding,
  type HealthStatus,
} from "@/lib/operations/health";
import { READOUT_MODES } from "@/lib/operations/readout";

const ALL_STATUSES: readonly HealthStatus[] = ["ok", "no_data", "attention", "blocked", "could_not_check"];

const finding = (status: HealthStatus, id = "x"): HealthFinding => ({
  id,
  status,
  severity: severityFor(status),
  facts: null,
  error: null,
});

/** Never queried: every test that uses it asserts the check never reached for the database. */
const NO_DB = {} as unknown as Pool;

const CONFIG: HealthConfig = {
  sourceStaleDays: 3,
  stuckDeliveryMinutes: 15,
  complaintWindowDays: 30,
  bounceAttentionRate: 0.02,
  bounceLimitRate: 0.05,
};

describe("severity", () => {
  it("maps every status, and only here", () => {
    expect(Object.fromEntries(ALL_STATUSES.map((s) => [s, severityFor(s)]))).toEqual({
      ok: "ok",
      no_data: "ok",
      attention: "attention",
      blocked: "blocked",
      // A check that could not run cannot vouch for anything, so it must never read as green.
      could_not_check: "attention",
    });
  });
});

describe("exit codes", () => {
  it("is 0 only when everything checked is fine or has no data", () => {
    expect(exitCodeFor([])).toBe(HEALTH_EXIT.ok);
    expect(exitCodeFor([finding("ok"), finding("no_data")])).toBe(0);
  });

  it("ranks blocked over could-not-check over attention", () => {
    expect(exitCodeFor([finding("attention")])).toBe(1);
    expect(exitCodeFor([finding("attention"), finding("could_not_check")])).toBe(3);
    expect(exitCodeFor([finding("attention"), finding("could_not_check"), finding("blocked")])).toBe(2);
  });

  it("never folds could-not-check into success", () => {
    // A monitor that is down, or a database that cannot be reached, must not look like a healthy system.
    expect(exitCodeFor([finding("ok"), finding("could_not_check")])).not.toBe(HEALTH_EXIT.ok);
  });
});

describe("configuration", () => {
  it("has sensible defaults, three days among them", () => {
    expect(loadHealthConfig({})).toEqual({
      sourceStaleDays: 3,
      stuckDeliveryMinutes: 15,
      complaintWindowDays: 30,
      bounceAttentionRate: 0.02,
      bounceLimitRate: 0.05,
    });
  });

  it("reads the stale-days setting", () => {
    expect(loadHealthConfig({ HEALTH_SOURCE_STALE_DAYS: "7" }).sourceStaleDays).toBe(7);
  });

  it("treats a blank value as unset rather than as zero", () => {
    // .env.example documents these with blank values; a blank turning into 0 days would mark every
    // source stale the moment someone copied the file.
    expect(loadHealthConfig({ HEALTH_SOURCE_STALE_DAYS: "", HEALTH_COMPLAINT_WINDOW_DAYS: "  " })).toMatchObject({
      sourceStaleDays: 3,
      complaintWindowDays: 30,
    });
  });

  it("refuses nonsense loudly", () => {
    expect(() => loadHealthConfig({ HEALTH_SOURCE_STALE_DAYS: "abc" })).toThrow(/Invalid health configuration/);
    expect(() => loadHealthConfig({ HEALTH_SOURCE_STALE_DAYS: "0" })).toThrow(/Invalid health configuration/);
    expect(() => loadHealthConfig({ HEALTH_BOUNCE_ATTENTION_PERCENT: "6", HEALTH_BOUNCE_LIMIT_PERCENT: "5" })).toThrow(
      /must be below/,
    );
  });

  it("keeps Gmail's limits out of configuration", () => {
    // Another party's limits. A setting that let them be loosened would make the check agree with
    // whoever turned it up.
    expect(GMAIL_SPAM_RATE_RECOMMENDED).toBe(0.001);
    expect(GMAIL_SPAM_RATE_LIMIT).toBe(0.003);
    // Setting a variable of that name changes nothing: there is no such setting to change.
    expect(loadHealthConfig({ HEALTH_SPAM_RATE_LIMIT: "50" })).toEqual(loadHealthConfig({}));
  });
});

describe("running the checks", () => {
  const throwing: HealthCheck = {
    id: "broken",
    label: "A broken check",
    evaluate: async () => {
      throw new Error("relation does not exist");
    },
    describe: () => {
      throw new Error("describe must not be called for a check that did not run");
    },
  };
  const fine: HealthCheck<{ n: number }> = {
    id: "fine",
    label: "A fine check",
    evaluate: async () => ({ status: "attention", facts: { n: 2 } }),
    describe: (f) => {
      const wording = { title: `n=${f.facts.n}`, detail: "d", action: null, facts: [] };
      return { plain: wording, business: wording, technical: wording };
    },
  };

  it("reports a check that throws as could-not-check, in its place, instead of throwing", async () => {
    const findings = await runHealthChecks(NO_DB, CONFIG, new Date(), [throwing, fine as HealthCheck]);

    expect(findings.map((f) => f.id)).toEqual(["broken", "fine"]);
    expect(findings[0]).toMatchObject({
      status: "could_not_check",
      severity: "attention",
      facts: null,
      error: expect.stringContaining("relation does not exist"),
    });
    // The other check still ran.
    expect(findings[1]).toMatchObject({ status: "attention", severity: "attention", facts: { n: 2 } });
  });

  it("derives severity from status, not from anything the check says", async () => {
    const [result] = await runHealthChecks(NO_DB, CONFIG, new Date(), [fine as HealthCheck]);
    expect(result.severity).toBe(severityFor(result.status));
  });

  it("refuses two checks with the same id, since findings are keyed by it", async () => {
    await expect(runHealthChecks(NO_DB, CONFIG, new Date(), [fine as HealthCheck, fine as HealthCheck])).rejects.toThrow(
      /share the id "fine"/,
    );
  });

  it("picks up a new check from the registry alone", async () => {
    // The extension point: a backup-age check is one more entry and nothing else.
    const registry: HealthCheck[] = [fine as HealthCheck];
    const findings = await runHealthChecks(NO_DB, CONFIG, new Date(), registry);

    expect(describeFinding(findings[0], registry).plain.title).toBe("n=2");
    expect(exitCodeFor(findings)).toBe(HEALTH_EXIT.attention);
  });
});

describe("the registry", () => {
  it("holds the three silent-failure checks, once each", () => {
    expect(HEALTH_CHECKS.map((c) => c.id)).toEqual(["source-freshness", "stuck-deliveries", "complaint-rate"]);
    expect(new Set(HEALTH_CHECKS.map((c) => c.id)).size).toBe(HEALTH_CHECKS.length);
  });

  it("gives every check a label, for the could-not-check wording", () => {
    for (const check of HEALTH_CHECKS) expect(check.label.length).toBeGreaterThan(5);
  });

  it("deliberately has no backup-age check yet", () => {
    // Waiting on a decision. The extension point is the registry, not a stub.
    expect(HEALTH_CHECKS.map((c) => c.id)).not.toContain("backup-age");
  });
});

describe("wording for a check that could not run", () => {
  const broken: HealthFinding = {
    id: "complaint-rate",
    status: "could_not_check",
    severity: "attention",
    facts: null,
    error: "connect ECONNREFUSED 127.0.0.1:5432",
  };

  it("says in every audience that nothing is known, and is never a clean result", () => {
    const wording = describeFinding(broken);
    for (const mode of READOUT_MODES) {
      expect(`${wording[mode].title} ${wording[mode].detail}`).toMatch(/Couldn't check|unavailable|could_not_check/);
    }
    expect(wording.plain.detail).toMatch(/Treat it as unknown rather than fine/);
  });

  it("carries the error to the audiences that can use it, and not to the plain one", () => {
    const wording = describeFinding(broken);
    expect(wording.technical.detail).toContain("ECONNREFUSED");
    expect(wording.business.detail).toContain("ECONNREFUSED");
    expect(wording.plain.detail).not.toContain("ECONNREFUSED");
  });

  it("survives a check whose own wording throws, and says so rather than hiding the finding", () => {
    const faulty: HealthCheck = {
      id: "faulty",
      label: "A check with a bug in its wording",
      evaluate: async () => ({ status: "blocked", facts: {} }),
      describe: () => {
        throw new TypeError("cannot read properties of undefined");
      },
    };
    const blocked: HealthFinding = { id: "faulty", status: "blocked", severity: "blocked", facts: {}, error: null };

    const wording = describeFinding(blocked, [faulty]);

    // The operations page must not 500 because of a typo in someone's wording...
    for (const mode of READOUT_MODES) expect(wording[mode].title.length).toBeGreaterThan(0);
    // ...and the failure is loud in the words themselves, not swallowed.
    expect(wording.technical.detail).toContain("TypeError: cannot read properties of undefined");
    expect(wording.technical.title).toContain("describe failed");
    // Severity was decided elsewhere and is untouched by any of this.
    expect(blocked.severity).toBe("blocked");
  });

  it("still words a finding whose check this build does not know", () => {
    const wording = describeFinding({ ...finding("attention", "mystery"), facts: { anything: 1 } });
    expect(wording.technical.title).toBe("mystery: attention");
    expect(wording.plain.detail).toMatch(/does not know/);
  });
});
