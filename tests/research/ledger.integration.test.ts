/**
 * The claim ledger and the research flow over a real database.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadBrief } from "@/lib/research/brief";
import { searchRules } from "@/lib/research/search";
import { latestChecks, recordChecks, verifyRequirement } from "@/lib/research/verify";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

describe.skipIf(!hasTestDb)("claim ledger", () => {
  let pool: Pool;
  let requirementId: string;
  let policyId: string;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
    policyId = (
      await pool.query<{ id: string }>(
        `INSERT INTO regulatory_policies (policy_code, title, jurisdiction, affected_trades, enforcement_date, impact_summary)
         VALUES ('HAND_1', 'Steel tariff on imported pumps', 'US-FEDERAL', ARRAY['liquid_cooling'], '2027-06-30', 'Raises duty on imported pump castings')
         RETURNING id::text`,
      )
    ).rows[0].id;
    requirementId = (
      await pool.query<{ id: string }>(
        `INSERT INTO requirements (label, attributes, created_by, regulatory_policy_id, quantity_units, needed_by)
         VALUES ('Pump', '{}'::jsonb, 'tester', $1::uuid, 400, '2027-04-07') RETURNING id::text`,
        [policyId],
      )
    ).rows[0].id;
  });
  afterAll(async () => {
    await pool.end();
  });

  it("refuses to change or delete a recorded check", async () => {
    await recordChecks(
      pool,
      [{ subjectType: "policy", subjectId: policyId, claimKey: "k", claimText: "t", claimedValue: null, foundValue: null, layer: "register", sourceRef: null, status: "verified", detail: null }],
      "tester",
    );
    await expect(pool.query("UPDATE claim_checks SET status = 'conflict'")).rejects.toThrow();
    await expect(pool.query("DELETE FROM claim_checks")).rejects.toThrow();
  });

  it("refuses an unnamed check and a could_not_check without a reason", async () => {
    const base = { subjectType: "policy" as const, subjectId: policyId, claimKey: "k", claimText: "t", claimedValue: null, foundValue: null, layer: "register" as const, sourceRef: null, detail: null };
    await expect(recordChecks(pool, [{ ...base, status: "verified" }], " ")).rejects.toThrow();
    await expect(recordChecks(pool, [{ ...base, status: "could_not_check" }], "tester")).rejects.toThrow();
  });

  it("a hand-entered rule verifies as unverified, and an unreachable register is recorded rather than raised", async () => {
    const result = await verifyRequirement(pool, requirementId, {
      lookup: async () => {
        throw new Error("should not be called for a hand-entered rule");
      },
      checkedBy: "tester",
    });
    expect(result?.checks.find((c) => c.layer === "register")?.status).toBe("unverified");
    const stored = await latestChecks(pool, "policy", policyId, "register");
    expect(stored.find((c) => c.claimKey === "provenance")?.checkedBy).toBe("tester");
  });

  it("builds a brief without touching the network", async () => {
    const brief = await loadBrief(pool, requirementId);
    expect(brief?.registerCheckedAt).not.toBeNull();
    expect(brief?.actions.join(" ")).toMatch(/No pending intimations/);
  });

  it("searches rules by words and survives malformed query text", async () => {
    const hits = await searchRules(pool, "pump tariff");
    expect(hits.map((h) => h.id)).toContain(policyId);
    await expect(searchRules(pool, '"unterminated -- (')).resolves.toBeDefined();
  });
});
