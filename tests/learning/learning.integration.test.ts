import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eligibility, guardMistake, listMistakes, loadDecisions, readiness, recordMistake, type HumanDecision } from "@/lib/learning/learning";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

const decision = (over: Partial<HumanDecision> = {}): HumanDecision => ({
  decisionKind: "candidate_review", subjectId: "x", label: "dismissed", reason: "out of scope", decidedAt: null, automated: false, ...over,
});

describe("labels", () => {
  it("never treats the system's own decision as a label", () => {
    expect(eligibility(decision({ automated: true }))).toEqual({ eligible: false, why: "automated" });
  });
  it("a decision with no reason cannot be learned from", () => {
    expect(eligibility(decision({ reason: null }))).toEqual({ eligible: false, why: "no_reason" });
    expect(eligibility(decision({ reason: "  " }))).toEqual({ eligible: false, why: "no_reason" });
  });
  it("a human decision with a reason is a label", () => {
    expect(eligibility(decision()).eligible).toBe(true);
  });
  it("is not ready on few labels, and says exactly what is missing", () => {
    const [report] = readiness([decision(), decision({ label: "promoted", reason: "clear match" })]);
    expect(report.ready).toBe(false);
    expect(report.blockers.join(" ")).toMatch(/50 needed/);
  });
  it("one outcome only cannot be told apart, however many there are", () => {
    const many = Array.from({ length: 80 }, () => decision());
    const [report] = readiness(many);
    expect(report.ready).toBe(false);
    expect(report.blockers.join(" ")).toMatch(/only one outcome/);
  });
  it("is ready only when every outcome has enough reasoned human labels", () => {
    const rows = [
      ...Array.from({ length: 50 }, () => decision()),
      ...Array.from({ length: 50 }, () => decision({ label: "promoted", reason: "matches scope" })),
    ];
    expect(readiness(rows)[0].ready).toBe(true);
  });
  it("automated rows do not count toward readiness", () => {
    const rows = [
      ...Array.from({ length: 50 }, () => decision()),
      ...Array.from({ length: 50 }, () => decision({ label: "promoted", automated: true })),
    ];
    expect(readiness(rows)[0].ready).toBe(false);
  });
});

describe.skipIf(!hasTestDb)("mistake log and decision view", () => {
  let pool: Pool;
  const base = { area: "email", whatHappened: "w", reason: "r", countermeasure: "c", recordedBy: "tester" };

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  it("an entry without a guard is open, and closing it needs a named guard", async () => {
    const id = await recordMistake(pool, base);
    expect((await listMistakes(pool, "open")).map((m) => m.id)).toContain(id);
    await expect(guardMistake(pool, id, " ")).rejects.toThrow();
    await guardMistake(pool, id, "tests/x.test.ts");
    expect((await listMistakes(pool, "open")).map((m) => m.id)).not.toContain(id);
  });

  it("refuses a missing reason or countermeasure", async () => {
    await expect(recordMistake(pool, { ...base, reason: " " })).rejects.toThrow();
    await expect(recordMistake(pool, { ...base, countermeasure: "" })).rejects.toThrow();
  });

  it("is never deleted, and a guarded entry is final", async () => {
    const id = await recordMistake(pool, { ...base, guard: "tests/y.test.ts" });
    await expect(pool.query("DELETE FROM mistake_log WHERE id = $1::uuid", [id])).rejects.toThrow(/never deleted/);
    await expect(pool.query("UPDATE mistake_log SET reason = 'other' WHERE id = $1::uuid", [id])).rejects.toThrow();
  });

  it("an open entry cannot have its story rewritten, only its guard added", async () => {
    const id = await recordMistake(pool, base);
    await expect(pool.query("UPDATE mistake_log SET reason = 'changed' WHERE id = $1::uuid", [id])).rejects.toThrow(/only the guard/);
  });

  it("the decision view marks automatic promotions as automated", async () => {
    const policyId = (
      await pool.query<{ id: string }>(
        `INSERT INTO regulatory_policies (policy_code, title, jurisdiction, affected_trades, enforcement_date)
         VALUES ('P1', 't', 'US-FEDERAL', ARRAY['liquid_cooling'], '2027-01-01') RETURNING id::text`,
      )
    ).rows[0].id;
    await pool.query(
      `INSERT INTO policy_candidates (source_code, document_number, title, url, published_on, raw, status, reviewed_by, reviewed_at, promoted_policy_id, promoted_automatically, dismissed_reason)
       VALUES ('US_FEDERAL_REGISTER', 'd1', 't', 'https://x', '2026-01-01', '{}'::jsonb, 'promoted', 'auto-gate', now(), $1::uuid, true, NULL),
              ('US_FEDERAL_REGISTER', 'd2', 't2', 'https://y', '2026-01-02', '{}'::jsonb, 'dismissed', 'amit', now(), NULL, false, 'not our trade')`,
      [policyId],
    );
    const rows = (await loadDecisions(pool)).filter((r) => r.decisionKind === "candidate_review");
    expect(rows).toHaveLength(2);
    const auto = rows.find((r) => r.label === "promoted")!;
    const human = rows.find((r) => r.label === "dismissed")!;
    expect(auto.automated).toBe(true);
    expect(eligibility(auto)).toEqual({ eligible: false, why: "automated" });
    expect(eligibility(human)).toEqual({ eligible: true });
  });
});
