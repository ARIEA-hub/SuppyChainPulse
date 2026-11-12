/**
 * Drafts quote the needed-by date, through the real database, and the research check agrees.
 * Run under TZ=Asia/Kolkata to prove a DATE does not shift a day on the way through.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { databaseChecks, loadRequirementEvidence } from "@/lib/research/verify";
import { createTestPool, hasTestDb, resetSchema, truncateAll } from "../helpers/db";
import { draftOne } from "../helpers/requirements";

describe.skipIf(!hasTestDb)("dated drafts", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await truncateAll(pool);
    await pool.query("TRUNCATE requirements, supplier_capabilities, counterparties CASCADE");
  });

  const bodyOf = async (id: string) =>
    (await pool.query<{ body: string }>("SELECT body FROM requirement_intimations WHERE id = $1::uuid", [id])).rows[0].body;

  it("quotes the stored date exactly, never the day before", async () => {
    const { intimationId } = await draftOne(pool, { neededBy: "2027-03-31" });
    const body = await bodyOf(intimationId);
    expect(body).toContain("400 units by 2027-03-31.");
    expect(body).not.toMatch(/within \d+ weeks?/);
  });

  it("states no deadline when none is recorded", async () => {
    const { intimationId } = await draftOne(pool, { neededBy: undefined });
    expect(await bodyOf(intimationId)).not.toMatch(/ by \d{4}-\d{2}-\d{2}|within \d+ weeks?/);
  });

  it("the research check verifies it now and a year from now", async () => {
    const { requirementId } = await draftOne(pool, { neededBy: "2027-03-31" });
    const evidence = (await loadRequirementEvidence(pool, requirementId))!;
    for (const asOf of ["2026-11-13", "2027-02-01", "2027-03-30"]) {
      const date = databaseChecks(evidence, new Date(`${asOf}T00:00:00Z`)).filter((c) => c.claimKey === "deadline_date");
      expect(date).toHaveLength(1);
      expect(date[0].status).toBe("verified");
    }
  });
});
