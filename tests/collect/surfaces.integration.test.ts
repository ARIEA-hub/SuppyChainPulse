/** What the two review lists record about what was shown (migration 0031). */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { recordCandidateQueue, recordSupplyOptions } from "@/lib/collect/surfaces";
import { silentLogger } from "@/lib/logger";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

describe.skipIf(!hasTestDb)("review list exposure", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE exposure_log");
  });

  const rows = async () =>
    (await pool.query("SELECT surface, item_type, item_id::text, viewer, rank_position, list_size, rank_basis, ranker_version FROM exposure_log ORDER BY rank_position")).rows;

  it("records the candidate queue in the order shown, with why", async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    const written = await recordCandidateQueue(
      pool,
      [
        { id: first, publishedOn: "2026-11-02", scope: "in_scope" },
        { id: second, publishedOn: "2026-11-01", scope: "unknown" },
      ],
      "Amit",
      { outOfScopeHidden: true },
    );
    expect(written).toBe(2);
    const saved = await rows();
    expect(saved.map((r) => [r.item_id, r.rank_position, r.list_size, r.viewer])).toEqual([
      [first, 1, 2, "Amit"],
      [second, 2, 2, "Amit"],
    ]);
    expect(saved[0]).toMatchObject({ surface: "candidate_queue", item_type: "policy_candidate", ranker_version: "published_desc_v1" });
    expect(saved[0].rank_basis).toBe("published 2026-11-02, newest first; triage in_scope; out-of-scope documents hidden");
  });

  it("records supply options and says when a lead time is unknown", async () => {
    await recordSupplyOptions(
      pool,
      [
        { matchId: randomUUID(), verdict: "direct", leadTimeWeeks: 2, score: 0.9 },
        { matchId: randomUUID(), verdict: "indeterminate", leadTimeWeeks: null, score: 0.4 },
      ],
      "Amit",
    );
    const saved = await rows();
    expect(saved.map((r) => r.rank_basis)).toEqual([
      "verdict direct, then lead time 2 weeks, then score 0.9",
      "verdict indeterminate, then lead time unknown, then score 0.4",
    ]);
    expect(saved[0]).toMatchObject({ surface: "supply_options", item_type: "requirement_match" });
  });

  it("records nothing for an empty list", async () => {
    expect(await recordSupplyOptions(pool, [], "Amit")).toBe(0);
    expect(await rows()).toEqual([]);
  });

  it("a failure to record warns and never reaches the reviewer", async () => {
    const warn = vi.fn();
    // A blank viewer breaks a database rule, standing in for any failure to write.
    const written = await recordSupplyOptions(pool, [{ matchId: randomUUID(), verdict: "direct", leadTimeWeeks: 1, score: 1 }], " ", { ...silentLogger, warn });
    expect(written).toBe(0);
    expect(warn).toHaveBeenCalledWith("exposure not recorded", expect.objectContaining({ surface: "supply_options" }));
    expect(await rows()).toEqual([]);
  });
});
