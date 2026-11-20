/**
 * The three collection-only records and first-seen time (migrations 0030 to 0033).
 * Each test is a rule from docs/PEAS.md or docs/decisions/0001 turned into something that can fail.
 */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { currentCompanyProfile, eraseCompanyProfile, saveCompanyProfile } from "@/lib/collect/company-profile";
import { logExposure } from "@/lib/collect/exposure";
import { outcomesFor, recordOutcome } from "@/lib/collect/outcomes";
import { eligibility, loadDecisions } from "@/lib/learning/learning";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

const base = { displayName: "Acme Fabrication", roles: ["manufacturer" as const], purpose: "To rank rules relevant to your imports", suppliedBy: "Amit" };

describe.skipIf(!hasTestDb)("collection records", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE company_profiles, exposure_log, policy_candidates CASCADE");
    await pool.query("ALTER TABLE outcome_events DISABLE TRIGGER outcome_events_protect");
    await pool.query("TRUNCATE outcome_events");
    await pool.query("ALTER TABLE outcome_events ENABLE TRIGGER outcome_events_protect");
  });

  describe("company profiles", () => {
    it("an edit is a new version and the old one stays", async () => {
      const first = await saveCompanyProfile(pool, { ...base, hsChapters: [84] });
      const second = await saveCompanyProfile(pool, { ...base, companyId: first.companyId, hsChapters: [84, 73] });
      expect([first.version, second.version]).toEqual([1, 2]);
      expect((await currentCompanyProfile(pool, first.companyId))?.hsChapters).toEqual([73, 84]);
      const all = await pool.query("SELECT version FROM company_profiles WHERE company_id = $1::uuid ORDER BY version", [first.companyId]);
      expect(all.rows.map((r) => r.version)).toEqual([1, 2]);
    });

    it("normalises lists so identical statements compare equal", async () => {
      const { companyId } = await saveCompanyProfile(pool, { ...base, originCountries: ["ind", "CHN", "IND"], trades: ["hvac", "electrical", "hvac"] });
      const profile = await currentCompanyProfile(pool, companyId);
      expect(profile?.originCountries).toEqual(["CHN", "IND"]);
      expect(profile?.trades).toEqual(["electrical", "hvac"]);
    });

    it("refuses no purpose, no role, a bad HS chapter and a bad country code", async () => {
      await expect(saveCompanyProfile(pool, { ...base, purpose: "  " })).rejects.toThrow(/purpose/);
      await expect(saveCompanyProfile(pool, { ...base, roles: [] })).rejects.toThrow(/role/);
      await expect(saveCompanyProfile(pool, { ...base, hsChapters: [100] })).rejects.toThrow(/HS chapter/);
      await expect(saveCompanyProfile(pool, { ...base, originCountries: ["IN"] })).rejects.toThrow(/three-letter/);
    });

    it("the database refuses what the library would, and a trade outside the vocabulary", async () => {
      await expect(pool.query("INSERT INTO company_profiles (company_id, version, display_name, roles, purpose, supplied_by) VALUES (gen_random_uuid(), 1, 'X', '{}', 'p', 'a')")).rejects.toThrow();
      await expect(saveCompanyProfile(pool, { ...base, trades: ["basket_weaving"] })).rejects.toThrow(/trade/i);
    });

    it("cannot be edited in place, but can be erased", async () => {
      const { companyId } = await saveCompanyProfile(pool, base);
      await expect(pool.query("UPDATE company_profiles SET display_name = 'Other'")).rejects.toThrow(/versioned/);
      await saveCompanyProfile(pool, { ...base, companyId });
      expect(await eraseCompanyProfile(pool, companyId)).toBe(2);
      expect(await currentCompanyProfile(pool, companyId)).toBeNull();
    });
  });

  describe("exposure log", () => {
    const ctx = { surface: "candidate_queue", viewer: "Amit", rankerVersion: "newest-first/v1" };
    const item = (basis = "newest first") => ({ itemType: "policy_candidate", itemId: randomUUID(), rankBasis: basis });

    it("derives position and list size from the order, not from the caller", async () => {
      await logExposure(pool, ctx, [item(), item(), item()]);
      const rows = await pool.query("SELECT rank_position, list_size FROM exposure_log ORDER BY rank_position");
      expect(rows.rows).toEqual([{ rank_position: 1, list_size: 3 }, { rank_position: 2, list_size: 3 }, { rank_position: 3, list_size: 3 }]);
    });

    it("records the whole list or none of it", async () => {
      await expect(logExposure(pool, ctx, [item(), item("  ")])).rejects.toThrow();
      expect((await pool.query("SELECT count(*)::int AS n FROM exposure_log")).rows[0].n).toBe(0);
    });

    it("keeps the probability an item was chosen with, and refuses an impossible one", async () => {
      await logExposure(pool, ctx, [{ ...item(), selectionProbability: 0.2 }]);
      expect(Number((await pool.query("SELECT selection_probability AS p FROM exposure_log")).rows[0].p)).toBeCloseTo(0.2);
      await expect(logExposure(pool, ctx, [{ ...item(), selectionProbability: 0 }])).rejects.toThrow();
      await expect(logExposure(pool, ctx, [{ ...item(), selectionProbability: 1.5 }])).rejects.toThrow();
    });

    it("is append-only", async () => {
      await logExposure(pool, ctx, [item()]);
      await expect(pool.query("UPDATE exposure_log SET viewer = 'x'")).rejects.toThrow(/append-only/);
      await expect(pool.query("DELETE FROM exposure_log")).rejects.toThrow(/append-only/);
    });
  });

  describe("outcome events", () => {
    const rule = () => ({ subjectType: "policy_candidate" as const, subjectId: randomUUID(), recordedBy: "Amit" });

    it("no row means unknown: nothing is ever recorded as 'no outcome'", async () => {
      expect(await outcomesFor(pool, "intimation", randomUUID())).toEqual([]);
      await expect(pool.query("INSERT INTO outcome_events (subject_type, subject_id, outcome, recorded_by) VALUES ('intimation', gen_random_uuid(), 'none', 'a')")).rejects.toThrow();
    });

    it("credit for the platform needs the company's own confirmation", async () => {
      const subject = { subjectType: "requirement" as const, subjectId: randomUUID(), recordedBy: "Amit" };
      await expect(recordOutcome(pool, { ...subject, outcome: "shortage_avoided" })).rejects.toThrow(/outcome_credit_needs_company/);
      await recordOutcome(pool, { ...subject, outcome: "shortage_avoided", companyConfirmed: true });
      expect(await outcomesFor(pool, "requirement", subject.subjectId)).toHaveLength(1);
    });

    it("a relevance verdict is about a rule, not a message", async () => {
      await expect(recordOutcome(pool, { subjectType: "intimation", subjectId: randomUUID(), outcome: "relevant", recordedBy: "A" })).rejects.toThrow(/outcome_relevance_is_about_a_rule/);
    });

    it("a relevance verdict is a label only with a reason, through the same view as every other label", async () => {
      const withReason = { ...rule(), outcome: "not_relevant" as const, reason: "We do not import this product" };
      const bare = { ...rule(), outcome: "relevant" as const, reason: "   " };
      await recordOutcome(pool, withReason);
      await recordOutcome(pool, bare);
      const rows = (await loadDecisions(pool)).filter((d) => d.decisionKind === "relevance_verdict");
      const a = rows.find((d) => d.subjectId === withReason.subjectId)!;
      const b = rows.find((d) => d.subjectId === bare.subjectId)!;
      expect(a).toMatchObject({ label: "not_relevant", reason: "We do not import this product", automated: false });
      expect(eligibility(a)).toEqual({ eligible: true });
      expect(b.reason).toBeNull(); // blank stored as none
      expect(eligibility(b)).toEqual({ eligible: false, why: "no_reason" });
    });

    it("an automatic verdict is never a label", async () => {
      await recordOutcome(pool, { ...rule(), outcome: "relevant", reason: "model said so", source: "automatic" });
      const row = (await loadDecisions(pool)).find((d) => d.decisionKind === "relevance_verdict")!;
      expect(eligibility(row)).toEqual({ eligible: false, why: "automated" });
    });

    it("a correction supersedes the mistaken entry and the history stays", async () => {
      const subject = rule();
      const wrong = await recordOutcome(pool, { ...subject, outcome: "relevant", reason: "misread" });
      await recordOutcome(pool, { ...subject, outcome: "not_relevant", reason: "correction", supersedes: wrong });
      expect((await outcomesFor(pool, "policy_candidate", subject.subjectId)).map((o) => o.outcome)).toEqual(["not_relevant"]);
      expect((await loadDecisions(pool)).filter((d) => d.subjectId === subject.subjectId).map((d) => d.label)).toEqual(["not_relevant"]);
      expect((await pool.query("SELECT count(*)::int AS n FROM outcome_events")).rows[0].n).toBe(2);
    });

    it("is append-only", async () => {
      await recordOutcome(pool, { ...rule(), outcome: "reply_positive" });
      await expect(pool.query("UPDATE outcome_events SET outcome = 'reply_negative'")).rejects.toThrow(/append-only/);
      await expect(pool.query("DELETE FROM outcome_events")).rejects.toThrow(/append-only/);
    });
  });

  describe("first seen", () => {
    const insertCandidate = (extra = "") =>
      pool.query<{ id: string }>(
        `INSERT INTO policy_candidates (source_code, document_number, title, url, published_on, raw ${extra ? ", first_seen_at" : ""})
         VALUES ('US_FEDERAL_REGISTER', $1::text, 't', 'https://x', (now() AT TIME ZONE 'UTC')::date - 3, '{}'::jsonb ${extra ? ", NULL" : ""}) RETURNING id::text`,
        [randomUUID()],
      );

    it("is set when the item is first written", async () => {
      const { rows } = await insertCandidate();
      const seen = await pool.query("SELECT first_seen_at FROM policy_candidates WHERE id = $1::uuid", [rows[0].id]);
      expect(Date.now() - seen.rows[0].first_seen_at.getTime()).toBeLessThan(60_000);
    });

    it("does not move on a re-poll, and cannot be rewritten", async () => {
      const { rows } = await insertCandidate();
      const before = (await pool.query("SELECT first_seen_at FROM policy_candidates WHERE id = $1::uuid", [rows[0].id])).rows[0].first_seen_at;
      await pool.query("UPDATE policy_candidates SET retrieved_at = now() + interval '5 days' WHERE id = $1::uuid", [rows[0].id]);
      await pool.query("UPDATE policy_candidates SET first_seen_at = '2001-01-01' WHERE id = $1::uuid", [rows[0].id]);
      const after = (await pool.query("SELECT first_seen_at FROM policy_candidates WHERE id = $1::uuid", [rows[0].id])).rows[0].first_seen_at;
      expect(after.getTime()).toBe(before.getTime());
    });

    it("an item whose first sighting is unknown stays unknown and is left out of the latency view", async () => {
      const { rows } = await insertCandidate("explicit null");
      await pool.query("UPDATE policy_candidates SET title = 'changed' WHERE id = $1::uuid", [rows[0].id]);
      expect((await pool.query("SELECT first_seen_at FROM policy_candidates WHERE id = $1::uuid", [rows[0].id])).rows[0].first_seen_at).toBeNull();
      expect((await pool.query("SELECT count(*)::int AS n FROM policy_candidate_latency WHERE id = $1::uuid", [rows[0].id])).rows[0].n).toBe(0);
    });

    it("the latency view gives whole days from publication to first sighting", async () => {
      const { rows } = await insertCandidate();
      expect((await pool.query("SELECT days_to_first_seen AS d FROM policy_candidate_latency WHERE id = $1::uuid", [rows[0].id])).rows[0].d).toBe(3);
    });
  });
});
