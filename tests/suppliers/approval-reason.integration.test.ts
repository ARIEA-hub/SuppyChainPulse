/**
 * An approval may say why (migration 0028). Optional, and a blank is "none", never an empty label.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eligibility, loadDecisions } from "@/lib/learning/learning";
import { decideIntimation } from "@/lib/suppliers/requirements";
import { createTestPool, hasTestDb, resetSchema, truncateAll } from "../helpers/db";
import { draftOne } from "../helpers/requirements";

describe.skipIf(!hasTestDb)("approval reason", () => {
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

  const stored = async (id: string) =>
    (await pool.query<{ status: string; approval_reason: string | null; withheld_reason: string | null }>(
      "SELECT status, approval_reason, withheld_reason FROM requirement_intimations WHERE id = $1::uuid",
      [id],
    )).rows[0];

  it("approves without a reason, as before, and stores none", async () => {
    const { intimationId } = await draftOne(pool);
    await decideIntimation(pool, intimationId, "approved", "Amit");
    expect(await stored(intimationId)).toEqual({ status: "approved", approval_reason: null, withheld_reason: null });
  });

  it("stores a written reason, trimmed", async () => {
    const { intimationId } = await draftOne(pool);
    await decideIntimation(pool, intimationId, "approved", "Amit", "  Direct fit, ships first  ");
    expect((await stored(intimationId)).approval_reason).toBe("Direct fit, ships first");
  });

  it("stores a blank reason as none, not as an empty label", async () => {
    const { intimationId } = await draftOne(pool);
    await decideIntimation(pool, intimationId, "approved", "Amit", "   ");
    expect((await stored(intimationId)).approval_reason).toBeNull();
  });

  it("the database itself refuses an empty approval reason", async () => {
    const { intimationId } = await draftOne(pool);
    await expect(
      pool.query("UPDATE requirement_intimations SET status = 'approved', approved_by = 'A', approval_reason = '  ' WHERE id = $1::uuid", [intimationId]),
    ).rejects.toThrow(/intimation_approval_reason_meaningful/);
  });

  it("withholding still needs a reason, and does not write the approval column", async () => {
    const { intimationId } = await draftOne(pool);
    await expect(decideIntimation(pool, intimationId, "withheld", "Amit", " ")).rejects.toThrow(/needs a reason/);
    await decideIntimation(pool, intimationId, "withheld", "Amit", "Capacity committed");
    expect(await stored(intimationId)).toEqual({ status: "withheld", approval_reason: null, withheld_reason: "Capacity committed" });
  });

  it("an approval with a reason becomes a label; one without does not", async () => {
    const first = await draftOne(pool);
    await decideIntimation(pool, first.intimationId, "approved", "Amit", "Direct fit");
    const row = (await loadDecisions(pool)).find((d) => d.subjectId === first.intimationId)!;
    expect(row).toMatchObject({ label: "approved", reason: "Direct fit" });
    expect(eligibility(row)).toEqual({ eligible: true });

    await pool.query("TRUNCATE requirements, supplier_capabilities, counterparties CASCADE");
    const second = await draftOne(pool);
    await decideIntimation(pool, second.intimationId, "approved", "Amit");
    const bare = (await loadDecisions(pool)).find((d) => d.subjectId === second.intimationId)!;
    expect(eligibility(bare)).toEqual({ eligible: false, why: "no_reason" });
  });
});
