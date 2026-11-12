/**
 * Approval is refused while a claim contradicts our records (migration 0029), checked live, in the
 * library, against the database layer only. Stale and unverified claims do not block.
 */
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eligibility, loadDecisions } from "@/lib/learning/learning";
import { databaseChecks, loadRequirementEvidence } from "@/lib/research/verify";
import { decideIntimation } from "@/lib/suppliers/requirements";
import { createTestPool, hasTestDb, resetSchema, truncateAll } from "../helpers/db";
import { draftOne } from "../helpers/requirements";

const isoDay = (offsetDays: number): string => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!hasTestDb)("approval and conflicting claims", () => {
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
    await pool.query("TRUNCATE requirements, supplier_capabilities, counterparties, approval_overrides CASCADE");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const status = async (id: string) =>
    (await pool.query<{ status: string }>("SELECT status FROM requirement_intimations WHERE id = $1::uuid", [id])).rows[0].status;
  const overrides = async () => (await pool.query("SELECT * FROM approval_overrides ORDER BY claim_key")).rows;
  const setQuantity = (requirementId: string, units: number) =>
    pool.query("UPDATE requirements SET quantity_units = $2::int WHERE id = $1::uuid", [requirementId, units]);

  it("blocks when a quantity changed after drafting, and names the claim and the record", async () => {
    const { requirementId, intimationId } = await draftOne(pool);
    await setQuantity(requirementId, 900);

    const attempt = decideIntimation(pool, intimationId, "approved", "Amit");
    await expect(attempt).rejects.toThrow(/Cannot approve/);
    await expect(attempt).rejects.toThrow(/the quantity/);
    await expect(attempt).rejects.toThrow(/"400".*"900"/);
    expect(await status(intimationId)).toBe("drafted");
    expect(await overrides()).toHaveLength(0);
  });

  it("is computed live: once the record is put right the same approval goes through", async () => {
    const { requirementId, intimationId } = await draftOne(pool);
    await setQuantity(requirementId, 900);
    await expect(decideIntimation(pool, intimationId, "approved", "Amit")).rejects.toThrow(/Cannot approve/);

    await setQuantity(requirementId, 400);
    await decideIntimation(pool, intimationId, "approved", "Amit");
    expect(await status(intimationId)).toBe("approved");
    expect(await overrides()).toHaveLength(0);
  });

  it("does not block on a stale claim", async () => {
    // Drafted 70 days ago when the need was N weeks away; the wording was true then and is not now.
    const neededBy = isoDay(200);
    const { requirementId, intimationId } = await draftOne(pool, { neededBy });
    const draftedAt = new Date(Date.now() - 70 * 86_400_000);
    const weeksThen = Math.round((new Date(`${neededBy}T00:00:00Z`).getTime() - draftedAt.getTime()) / (7 * 86_400_000));
    await pool.query(
      "UPDATE requirement_intimations SET drafted_at = $2::timestamptz, body = replace(body, $3::text, $4::text) WHERE id = $1::uuid",
      [intimationId, draftedAt.toISOString(), ` by ${neededBy}.`, ` within ${weeksThen} weeks.`],
    );

    // The premise: this claim really is "stale", not conflict or unverified by accident.
    const evidence = (await loadRequirementEvidence(pool, requirementId))!;
    const weeks = databaseChecks(evidence, new Date()).filter((c) => c.claimKey === "deadline_weeks");
    expect(weeks.map((c) => c.status)).toEqual(["stale"]);

    await decideIntimation(pool, intimationId, "approved", "Amit");
    expect(await status(intimationId)).toBe("approved");
    expect(await overrides()).toHaveLength(0);
  });

  it("does not block on an unverified claim", async () => {
    const { requirementId, intimationId } = await draftOne(pool);
    await pool.query("UPDATE requirements SET needed_by = NULL WHERE id = $1::uuid", [requirementId]); // the date can no longer be checked
    const evidence = (await loadRequirementEvidence(pool, requirementId))!;
    const date = databaseChecks(evidence, new Date()).filter((c) => c.claimKey === "deadline_date");
    expect(date.map((c) => c.status)).toEqual(["unverified"]); // the premise
    await decideIntimation(pool, intimationId, "approved", "Amit");
    expect(await status(intimationId)).toBe("approved");
  });

  it("never contacts a register while approving", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("a register was contacted during approval");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const { intimationId } = await draftOne(pool);
    await decideIntimation(pool, intimationId, "approved", "Amit");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("withholding is never blocked by a conflict", async () => {
    const { requirementId, intimationId } = await draftOne(pool);
    await setQuantity(requirementId, 900);
    await decideIntimation(pool, intimationId, "withheld", "Amit", "Quantity is being renegotiated");
    expect(await status(intimationId)).toBe("withheld");
  });

  describe("overriding", () => {
    it("needs a written reason, and without one nothing is recorded or approved", async () => {
      const { requirementId, intimationId } = await draftOne(pool);
      await setQuantity(requirementId, 900);

      await expect(decideIntimation(pool, intimationId, "approved", "Amit", undefined, { overrideConflicts: true })).rejects.toThrow(/needs a written reason/);
      await expect(decideIntimation(pool, intimationId, "approved", "Amit", "   ", { overrideConflicts: true })).rejects.toThrow(/needs a written reason/);
      expect(await status(intimationId)).toBe("drafted");
      expect(await overrides()).toHaveLength(0);
    });

    it("a reason alone, without asking to override, does not get past a conflict", async () => {
      const { requirementId, intimationId } = await draftOne(pool);
      await setQuantity(requirementId, 900);
      await expect(decideIntimation(pool, intimationId, "approved", "Amit", "Looks fine to me")).rejects.toThrow(/Cannot approve/);
    });

    it("is recorded: who, when, why and which claim", async () => {
      const { requirementId, intimationId } = await draftOne(pool);
      await setQuantity(requirementId, 900);
      await decideIntimation(pool, intimationId, "approved", "Amit", "Supplier confirmed 400 by phone; record is wrong", { overrideConflicts: true });

      expect(await status(intimationId)).toBe("approved");
      const rows = await overrides();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        intimation_id: intimationId,
        claim_key: "quantity",
        claimed_value: "400",
        found_value: "900",
        reason: "Supplier confirmed 400 by phone; record is wrong",
        overridden_by: "Amit",
      });
      expect(rows[0].overridden_at).toBeInstanceOf(Date);
    });

    it("records one row for each conflicting claim", async () => {
      const { requirementId, intimationId } = await draftOne(pool);
      await setQuantity(requirementId, 900);
      await pool.query("UPDATE requirements SET needed_by = '2027-09-30' WHERE id = $1::uuid", [requirementId]);
      await decideIntimation(pool, intimationId, "approved", "Amit", "Both confirmed with buyer", { overrideConflicts: true });
      expect((await overrides()).map((r) => r.claim_key)).toEqual(["deadline_date", "quantity"]);
    });

    it("the override reason is also the approval's reason, so it counts as a label", async () => {
      const { requirementId, intimationId } = await draftOne(pool);
      await setQuantity(requirementId, 900);
      await decideIntimation(pool, intimationId, "approved", "Amit", "Verified by phone", { overrideConflicts: true });

      const row = (await loadDecisions(pool)).find((d) => d.subjectId === intimationId)!;
      expect(row).toMatchObject({ label: "approved", reason: "Verified by phone" });
      expect(eligibility(row)).toEqual({ eligible: true });
    });

    it("asking to override when there is no conflict is an ordinary approval and records nothing", async () => {
      const { intimationId } = await draftOne(pool);
      await decideIntimation(pool, intimationId, "approved", "Amit", undefined, { overrideConflicts: true });
      expect(await status(intimationId)).toBe("approved");
      expect(await overrides()).toHaveLength(0);
    });

    it("the record cannot be changed or removed afterwards", async () => {
      const { requirementId, intimationId } = await draftOne(pool);
      await setQuantity(requirementId, 900);
      await decideIntimation(pool, intimationId, "approved", "Amit", "Verified", { overrideConflicts: true });
      await expect(pool.query("UPDATE approval_overrides SET reason = 'other'")).rejects.toThrow(/append-only/);
      await expect(pool.query("DELETE FROM approval_overrides")).rejects.toThrow(/append-only/);
    });
  });
});
