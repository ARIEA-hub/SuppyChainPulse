/**
 * Guards the redaction boundary.
 *
 * `lib/dashboard/queries` is the last place a confidential signal's real title and coordinates
 * exist. Anything it returns is serialised into the RSC payload and shipped to the browser, so
 * these tests assert on the *whole serialised view model*, not on individual fields — a future
 * field carrying the true location would fail them even if nobody thought to assert on it.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIDENTIAL_ENTITY_LABEL } from "@/lib/pipeline/masking";
import {
  compliantOutreach,
  createTestPool,
  hasTestDb,
  insertContractorNear,
  insertPolicy,
  insertSignal,
  resetSchema,
  truncateAll,
  COLUMBUS,
} from "../helpers/db";

const SECRET_TITLE = "Halcyon Ridge Biocontainment Expansion";

describe.skipIf(!hasTestDb)("dashboard queries — redaction boundary", () => {
  let pool: Pool;
  let queries: typeof import("@/lib/dashboard/queries");

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
    // The module reads through the shared pool; point it at the test database.
    vi.doMock("@/lib/db/pool", () => ({ getPool: () => pool, closePool: async () => undefined }));
    vi.doMock("server-only", () => ({}));
    queries = await import("@/lib/dashboard/queries");
  });
  afterAll(async () => {
    vi.doUnmock("@/lib/db/pool");
    await pool.end();
  });
  beforeEach(async () => {
    await truncateAll(pool);
  });

  describe("listSignals", () => {
    it("never emits a confidential signal's title or true coordinates", async () => {
      await insertSignal(pool, { visible: false, title: SECRET_TITLE, budget: 48_000_000 });

      const [signal] = await queries.listSignals();
      const serialised = JSON.stringify(signal);

      expect(signal.displayName).toBe(CONFIDENTIAL_ENTITY_LABEL);
      expect(serialised).not.toContain(SECRET_TITLE);
      expect(serialised).not.toContain("Halcyon");
      // The exact point, to any useful precision, must not survive.
      expect(serialised).not.toContain(String(COLUMBUS.lat));
      expect(serialised).not.toContain(String(COLUMBUS.lng));
      expect(serialised).not.toContain("39.96");
      expect(serialised).not.toContain("-82.99");
    });

    it("bands a confidential budget instead of quoting it", async () => {
      await insertSignal(pool, { visible: false, budget: 48_000_000 });

      const [signal] = await queries.listSignals();

      expect(signal.budgetLabel).toBe("$25M–$100M");
      expect(JSON.stringify(signal)).not.toContain("48000000");
    });

    it("reports a buffer that actually contains the true point", async () => {
      await insertSignal(pool, { visible: false });

      const [signal] = await queries.listSignals();

      const milesPerDegree = 69.047;
      const dLat = (signal.location.latitude - COLUMBUS.lat) * milesPerDegree;
      const dLon =
        (signal.location.longitude - COLUMBUS.lng) * milesPerDegree * Math.cos((COLUMBUS.lat * Math.PI) / 180);
      expect(Math.hypot(dLat, dLon)).toBeLessThanOrEqual(signal.location.bufferMiles);
      expect(signal.location.bufferMiles).toBeGreaterThan(0);
    });

    it("discloses a public signal in full", async () => {
      await insertSignal(pool, { visible: true, title: "Hyperscale AI Campus", budget: 12_500_000 });

      const [signal] = await queries.listSignals();

      expect(signal.displayName).toBe("Hyperscale AI Campus");
      expect(signal.visibility).toBe("public");
      expect(signal.budgetLabel).toBe("$12.5M");
      expect(signal.location.latitude).toBeCloseTo(COLUMBUS.lat, 4);
      expect(signal.location.bufferMiles).toBe(0);
    });

    it("counts masked and policy rows separately", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      const verified = await insertContractorNear(pool, signalId, {
        name: "Vetted Co", milesFromSignal: 10, verified: true,
      });
      const other = await insertContractorNear(pool, signalId, { name: "Other Co", milesFromSignal: 20 });
      const policyId = await insertPolicy(pool);
      await pool.query(
        `INSERT INTO matched_opportunities
           (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, disclosure_mode)
         VALUES ($1, $2, 10, 0.9, 'high_priority', 'masked')`,
        [signalId, verified],
      );
      await pool.query(
        `INSERT INTO matched_opportunities
           (signal_id, contractor_id, policy_id, spatial_distance_miles, vector_cosine_score,
            match_tier, disclosure_mode)
         VALUES ($1, $2, $3, 20, 0.8, 'secondary_niche', 'policy_only')`,
        [signalId, other, policyId],
      );

      const [signal] = await queries.listSignals();

      expect(signal).toMatchObject({ matchCount: 2, maskedMatchCount: 1, policyNoticeCount: 1 });
    });
  });

  describe("listPolicies", () => {
    it("derives active vs pending from the enforcement date", async () => {
      await insertPolicy(pool, { code: "PAST", enforcementDate: "2020-01-01" });
      await insertPolicy(pool, { code: "FUTURE", enforcementDate: "2099-01-01" });

      const policies = await queries.listPolicies();

      expect(policies.find((p) => p.policyCode === "PAST")?.status).toBe("active");
      expect(policies.find((p) => p.policyCode === "FUTURE")?.status).toBe("pending");
    });

    it("counts only policy notices that were actually sent", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      const sentTo = await insertContractorNear(pool, signalId, { name: "Sent Co", milesFromSignal: 5 });
      const waiting = await insertContractorNear(pool, signalId, { name: "Waiting Co", milesFromSignal: 6 });
      const policyId = await insertPolicy(pool);
      const { token, copy } = await compliantOutreach(pool, sentTo);
      await pool.query(
        `INSERT INTO matched_opportunities
           (signal_id, contractor_id, policy_id, spatial_distance_miles, vector_cosine_score,
            match_tier, disclosure_mode, match_status, generated_copy, unsubscribe_token, sent_at)
         VALUES ($1, $2, $3, 5, 0.9, 'high_priority', 'policy_only', 'outreach_sent', $4, $5, now())`,
        [signalId, sentTo, policyId, copy, token],
      );
      await pool.query(
        `INSERT INTO matched_opportunities
           (signal_id, contractor_id, policy_id, spatial_distance_miles, vector_cosine_score,
            match_tier, disclosure_mode, match_status)
         VALUES ($1, $2, $3, 6, 0.9, 'high_priority', 'policy_only', 'detected')`,
        [signalId, waiting, policyId],
      );

      const [policy] = await queries.listPolicies();

      expect(policy.noticesSent).toBe(1);
    });
  });

  describe("defaultCorridor", () => {
    it("prefers an origin_supplier and a destination", () => {
      const corridor = queries.defaultCorridor([
        { id: "hub", nodeName: "Hub", countryCode: "MEX", facilityType: "ftz_hub" },
        { id: "src", nodeName: "Src", countryCode: "IND", facilityType: "origin_supplier" },
        { id: "dst", nodeName: "Dst", countryCode: "USA", facilityType: "destination" },
      ]);

      expect(corridor).toEqual({ origin: "src", destination: "dst" });
    });

    it("falls back to any two distinct nodes", () => {
      const corridor = queries.defaultCorridor([
        { id: "a", nodeName: "A", countryCode: "IND", facilityType: null },
        { id: "b", nodeName: "B", countryCode: "USA", facilityType: null },
      ]);

      expect(corridor).toEqual({ origin: "a", destination: "b" });
    });

    it("returns null when a corridor cannot be formed", () => {
      expect(queries.defaultCorridor([])).toBeNull();
      expect(
        queries.defaultCorridor([{ id: "only", nodeName: "Only", countryCode: "USA", facilityType: null }]),
      ).toBeNull();
    });
  });
});
