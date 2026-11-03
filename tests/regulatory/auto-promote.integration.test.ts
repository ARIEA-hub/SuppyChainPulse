/**
 * Promotion without a person.
 *
 * Every test here is really the same question asked from a different side: what stops this from
 * creating a policy nobody checked that reaches the wrong contractors? Four gates — the source
 * switch, triage, map confidence, and a stated enforcement date — and each one is tested by
 * removing it and watching the candidate stay in the queue.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSyntheticEmbeddingProvider } from "@/lib/embeddings/synthetic";
import { silentLogger } from "@/lib/logger";
import { autoPromotePending, listAutoPromoted } from "@/lib/regulatory/auto-promote";
import { ingestDocuments, listCandidates } from "@/lib/regulatory/candidates";
import type { RegulatoryDocument } from "@/lib/regulatory/federal-register";
import { TRADE_MAP_VERSION } from "@/lib/regulatory/trade-map";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

const SOURCE = "US_FEDERAL_REGISTER";

/** 40 CFR 282 at `certain` confidence, with a stated effective date: the qualifying shape. */
const document = (overrides: Partial<RegulatoryDocument> = {}): RegulatoryDocument => ({
  documentNumber: "2026-21603",
  // Deliberately names no state: a state in the title is itself a gate, tested separately below.
  title: "Standards for Owners and Operators of Underground Storage Tanks",
  abstract: "EPA is revising the technical standards for underground storage tanks.",
  url: "https://www.federalregister.gov/documents/2026/10/22/2026-21603/nevada",
  publishedOn: "2026-10-22",
  effectiveOn: "2026-12-21",
  agencies: ["Environmental Protection Agency"],
  citations: [{ title: "40", part: "282", chapter: null }],
  raw: {},
  ...overrides,
});

describe.skipIf(!hasTestDb)("automatic promotion", () => {
  let pool: Pool;
  const deps = () => ({ pool, embeddings: createSyntheticEmbeddingProvider(), canonicalWeight: 0.6 });
  const run = (overrides: Partial<Parameters<typeof autoPromotePending>[1]> = {}) =>
    autoPromotePending(pool, { sourceCode: SOURCE, logger: silentLogger, ...overrides }, deps());

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE policy_candidates, regulatory_policies CASCADE");
    await pool.query("UPDATE regulatory_sources SET auto_promote = (code = $1)", [SOURCE]);
  });

  it("promotes a rule whose citation leaves nothing to judge", async () => {
    await ingestDocuments(pool, SOURCE, [document()]);

    const result = await run();

    expect(result).toMatchObject({ considered: 1, promoted: 1, leftForReview: 0 });
    const [policy] = await listAutoPromoted(pool);
    expect(policy).toMatchObject({
      policyCode: "US_FEDERAL_REGISTER:2026-21603",
      affectedTrades: ["environmental_remediation", "site_preparation"],
      enforcementDate: "2026-12-21",
      mapVersion: TRADE_MAP_VERSION,
    });
    expect(policy.rationale).toContain("40 CFR 282");
  });

  it("records on the candidate that no person decided it", async () => {
    await ingestDocuments(pool, SOURCE, [document()]);
    await run();

    const [candidate] = await listCandidates(pool);
    expect(candidate).toMatchObject({ status: "promoted", reviewedBy: `auto:${TRADE_MAP_VERSION}` });
  });

  describe("each gate, removed", () => {
    it("refuses outright when the source switch is off", async () => {
      await pool.query("UPDATE regulatory_sources SET auto_promote = FALSE");
      await ingestDocuments(pool, SOURCE, [document()]);

      await expect(run()).rejects.toThrow(/does not have auto_promote switched on/);
    });

    it("waits when the register stated no effective date", async () => {
      // The commonest reason a qualifying rule still waits, and the right one: an intimation
      // quotes that date to a supplier, so a guess becomes a false statement in an email.
      await ingestDocuments(pool, SOURCE, [document({ effectiveOn: null })]);

      const result = await run();
      expect(result).toMatchObject({ promoted: 0, leftForReview: 1 });
      expect(result.items[0].reason).toMatch(/stated no effective date/);
      expect(await listAutoPromoted(pool)).toHaveLength(0);
    });

    it("waits when the trade map is only likely", async () => {
      await ingestDocuments(pool, SOURCE, [document({ citations: [{ title: "2", part: "184", chapter: null }] })]);

      const result = await run();
      expect(result.items[0].reason).toMatch(/only likely/);
      expect(result.promoted).toBe(0);
    });

    it("waits when the trade map says nothing about the citation", async () => {
      await ingestDocuments(pool, SOURCE, [document({ citations: [{ title: "40", part: "180", chapter: null }] })]);

      const result = await run();
      expect(result.items[0].reason).toMatch(/No citation the trade map covers/);
    });

    it("waits when the title says the rule binds one state", async () => {
      // Published federally, binds Nevada. Promoted at the source default it would reach every
      // contractor in the country — which is what happened before this gate existed.
      await ingestDocuments(pool, SOURCE, [
        document({ title: "Nevada: Codification of Approved Underground Storage Tank Program" }),
      ]);

      const result = await run();

      expect(result).toMatchObject({ promoted: 0, leftForReview: 1 });
      expect(result.items[0].reason).toMatch(/--jurisdiction=US-NV/);
    });

    it("waits for a state that has never had a boundary or a mention anywhere", async () => {
      // The live hole. The guard once knew only the four states that had boundaries, so this title
      // answered "no state", passed, and auto-promoted at US-FEDERAL to every contractor in the
      // country. Naming a place needs a name, not geometry.
      await ingestDocuments(pool, SOURCE, [
        document({ documentNumber: "mt", title: "Montana: Standards for Underground Storage Tank Programs" }),
      ]);

      const result = await run();

      expect(result).toMatchObject({ promoted: 0, leftForReview: 1 });
      expect(result.items[0].reason).toMatch(/--jurisdiction=US-MT/);
      expect(await listAutoPromoted(pool)).toHaveLength(0);
    });

    it("sends West Virginia to West Virginia, not to Virginia", async () => {
      await ingestDocuments(pool, SOURCE, [
        document({ documentNumber: "wv", title: "West Virginia: Standards for Underground Storage Tank Programs" }),
      ]);

      const result = await run();

      expect(result.promoted).toBe(0);
      expect(result.items[0].reason).toMatch(/--jurisdiction=US-WV/);
      expect(result.items[0].reason).not.toMatch(/US-VA\b/);
    });

    it("waits when a title names two states, without offering either as the scope", async () => {
      await ingestDocuments(pool, SOURCE, [
        document({ documentNumber: "two", title: "Interstate Compact Between Nevada and Utah on Storage Tanks" }),
      ]);

      const result = await run();

      expect(result).toMatchObject({ promoted: 0, leftForReview: 1 });
      expect(result.items[0].reason).toMatch(/Nevada/);
      expect(result.items[0].reason).toMatch(/Utah/);
      // Scoping it to whichever was found first would under-reach the other state.
      expect(result.items[0].reason).not.toMatch(/--jurisdiction=US-(NV|UT)\b/);
    });

    it("waits when a state is named in the middle of the title or by postal code", async () => {
      await ingestDocuments(pool, SOURCE, [
        document({ documentNumber: "mid", title: "Air Plan Approval; New Mexico; Underground Storage Tanks" }),
        document({ documentNumber: "zip", title: "Storage Tank Program Notice, Cheyenne, WY;" }),
      ]);

      const result = await run();

      expect(result).toMatchObject({ promoted: 0, leftForReview: 2 });
    });

    it("never sees a document triage put out of scope", async () => {
      await ingestDocuments(pool, SOURCE, [document({ citations: [{ title: "50", part: "679", chapter: null }] })]);

      // Out-of-scope candidates are not in the reviewable set at all, so there is nothing to consider.
      expect(await run()).toMatchObject({ considered: 0, promoted: 0 });
    });
  });

  it("changes nothing on a dry run, having made every decision", async () => {
    await ingestDocuments(pool, SOURCE, [document()]);

    const result = await run({ dryRun: true });

    expect(result.promoted).toBe(1);
    expect(await listAutoPromoted(pool)).toHaveLength(0);
    expect((await listCandidates(pool))[0].status).toBe("new");
  });

  it("leaves a candidate alone when the policy write refuses it", async () => {
    // The realistic failure is the embedding call: the provider is down, or out of quota. A
    // candidate must survive that unchanged rather than being half-promoted or silently dropped.
    await ingestDocuments(pool, SOURCE, [document()]);
    const failing = {
      model: "broken",
      dimensions: 1536,
      embed: async (): Promise<number[][]> => {
        throw new Error("embedding provider unavailable");
      },
    };

    const result = await autoPromotePending(
      pool,
      { sourceCode: SOURCE, logger: silentLogger },
      { pool, embeddings: failing, canonicalWeight: 0.6 },
    );

    expect(result).toMatchObject({ promoted: 0, leftForReview: 1 });
    expect(result.items[0].reason).toMatch(/unavailable/);
    expect((await listCandidates(pool))[0].status).toBe("new");
    expect(await listAutoPromoted(pool)).toHaveLength(0);
  });

  it("reports every candidate it looked at, not only the ones it promoted", async () => {
    await ingestDocuments(pool, SOURCE, [
      document(),
      document({ documentNumber: "b", effectiveOn: null }),
      document({ documentNumber: "c", citations: [{ title: "40", part: "180", chapter: null }] }),
    ]);

    const result = await run();

    // "Why was this not promoted" is asked far more often than the opposite.
    expect(result.items).toHaveLength(3);
    expect(result.items.every((item) => item.reason.length > 0)).toBe(true);
  });
});
