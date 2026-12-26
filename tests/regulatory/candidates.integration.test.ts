/**
 * The queue between an official register and a live policy (migration 0022).
 *
 * The behaviours worth pinning: re-polling never overwrites a decision, promotion refuses the
 * things that would make a policy lie, and a promoted policy can be traced back to the document it
 * came from.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSyntheticEmbeddingProvider } from "@/lib/embeddings/synthetic";
import {
  dismissCandidate,
  ingestDocuments,
  listCandidates,
  listSources,
  promoteCandidate,
  recordPoll,
  regulatoryPosture,
  suggestTrades,
} from "@/lib/regulatory/candidates";
import type { RegulatoryDocument } from "@/lib/regulatory/federal-register";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

const SOURCE = "US_FEDERAL_REGISTER";

const document = (overrides: Partial<RegulatoryDocument> = {}): RegulatoryDocument => ({
  documentNumber: "2026-21622",
  title: "Virginia: Approval of State Coal Combustion Residuals Permit Program",
  abstract: "EPA is approving Virginia's CCR permit program under RCRA.",
  url: "https://www.federalregister.gov/documents/2026/10/22/2026-21622/virginia",
  publishedOn: "2026-10-22",
  effectiveOn: "2026-11-23",
  agencies: ["Environmental Protection Agency"],
  citations: [{ title: "40", part: "257", chapter: null }],
  raw: { document_number: "2026-21622" },
  ...overrides,
});

describe.skipIf(!hasTestDb)("the regulatory candidate queue", () => {
  let pool: Pool;
  const deps = () => ({ pool, embeddings: createSyntheticEmbeddingProvider(), canonicalWeight: 0.6 });

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE policy_candidates, regulatory_policies CASCADE");
  });

  describe("the source registry", () => {
    it("ships the Federal Register enabled, with its licence and automation on", async () => {
      const sources = await listSources(pool);
      const federal = sources.find((row) => row.code === SOURCE);
      expect(federal).toMatchObject({ defaultJurisdiction: "US-FEDERAL", enabled: true, autoPromote: true });
      expect(federal?.licenceNote).toMatch(/17 U.S.C. 105/);
    });

    it("registers the sources that have no machine interface, disabled, rather than omitting them", async () => {
      // A registry that lists only what is easy to poll implies the rest does not exist.
      const sources = await listSources(pool);
      for (const code of ["IN_EGAZETTE", "IN_DPIIT_QCO", "US_STATE_REGISTERS"]) {
        const manual = sources.find((row) => row.code === code);
        expect(manual).toMatchObject({ apiBase: null, enabled: false, autoPromote: false });
        expect(manual?.licenceNote.length).toBeGreaterThan(40);
      }
    });

    it("has EUR-Lex enabled, keyless, and without automation", async () => {
      const eurlex = (await listSources(pool)).find((row) => row.code === "EU_EURLEX");
      // CELLAR needs no registration — that requirement is for the separate SOAP service. What
      // had kept this off was the missing EU boundary, which 0024 supplies.
      expect(eurlex).toMatchObject({ enabled: true, defaultJurisdiction: "EU", autoPromote: false });
      expect(eurlex?.apiBase).toContain("publications.europa.eu");
      expect(eurlex?.licenceNote).toMatch(/no registration and no key/);
    });

    it("points the Indian sources at India once there is an India to point at", async () => {
      const sources = await listSources(pool);
      for (const code of ["IN_EGAZETTE", "IN_DPIIT_QCO"]) {
        // Still disabled, but for the right reason now: neither publishes anything to poll.
        expect(sources.find((row) => row.code === code)).toMatchObject({
          defaultJurisdiction: "IN",
          enabled: false,
          apiBase: null,
        });
      }
    });
  });

  describe("ingesting", () => {
    it("records a document with its triage verdict", async () => {
      const result = await ingestDocuments(pool, SOURCE, [document()]);

      expect(result).toMatchObject({ fetched: 1, inserted: 1, refreshed: 0, settled: 0, reviewable: 1 });
      const [candidate] = await listCandidates(pool);
      expect(candidate).toMatchObject({ documentNumber: "2026-21622", status: "new", scope: "in_scope" });
      expect(candidate.scopeReason).toContain("40 CFR 257");
    });

    it("can list oldest first, which is what \"Oldest waiting\" means", async () => {
      await ingestDocuments(pool, SOURCE, [
        document({ documentNumber: "2026-00001", publishedOn: "2026-01-02" }),
        document({ documentNumber: "2026-00002", publishedOn: "2026-03-02" }),
      ]);
      expect((await listCandidates(pool))[0].documentNumber).toBe("2026-00002");
      expect((await listCandidates(pool, { oldestFirst: true }))[0].documentNumber).toBe("2026-00001");
    });

    it("is idempotent, and refreshes text a reviewer has not looked at yet", async () => {
      await ingestDocuments(pool, SOURCE, [document()]);
      const again = await ingestDocuments(pool, SOURCE, [document({ title: "Corrected title" })]);

      expect(again).toMatchObject({ inserted: 0, refreshed: 1 });
      expect((await listCandidates(pool))[0].title).toBe("Corrected title");
    });

    it("leaves a decided candidate exactly as it was", async () => {
      await ingestDocuments(pool, SOURCE, [document()]);
      const [candidate] = await listCandidates(pool);
      await dismissCandidate(pool, candidate.id, "Amit", "state program, no trade we serve");

      const again = await ingestDocuments(pool, SOURCE, [document({ title: "Corrected title" })]);

      expect(again).toMatchObject({ inserted: 0, refreshed: 0, settled: 1 });
      const [after] = await listCandidates(pool);
      expect(after).toMatchObject({ title: document().title, status: "dismissed", reviewedBy: "Amit" });
    });

    it("counts a triaged-out document but keeps it out of the reviewable set", async () => {
      const result = await ingestDocuments(pool, SOURCE, [
        document({ documentNumber: "fish", citations: [{ title: "50", part: "679", chapter: null }] }),
      ]);

      expect(result).toMatchObject({ inserted: 1, reviewable: 0 });
      expect(await listCandidates(pool, { reviewableOnly: true })).toHaveLength(0);
      // Still there, and still findable: triage hides, it does not delete.
      expect(await listCandidates(pool)).toHaveLength(1);
    });

    it("records how far a poll got so the next one resumes", async () => {
      await ingestDocuments(pool, SOURCE, [document(), document({ documentNumber: "b", publishedOn: "2026-10-24" })]);
      await recordPoll(pool, SOURCE, "2026-10-24");

      const source = (await listSources(pool)).find((row) => row.code === SOURCE);
      expect(source?.lastDocumentDate).toBe("2026-10-24");
      expect(source?.lastPolledAt).not.toBeNull();
    });
  });

  describe("the trade suggestion", () => {
    it("is advisory, and says nothing about most regulatory prose", () => {
      expect(suggestTrades({ title: document().title, abstract: document().abstract })).toEqual([]);
    });

    it("is wrong often enough that nothing may act on it", () => {
      // The real failure from the first poll: a hospital's name matching a trade.
      expect(
        suggestTrades({ title: "Establishment of Class E Airspace; Havana, IL", abstract: "Mason District Hospital Heliport." }),
      ).toContain("masonry");
    });
  });

  describe("promoting", () => {
    async function pending(overrides: Partial<RegulatoryDocument> = {}): Promise<string> {
      await ingestDocuments(pool, SOURCE, [document(overrides)]);
      return (await listCandidates(pool))[0].id;
    }

    it("creates a policy carrying provenance back to the document", async () => {
      const candidateId = await pending();

      const policyId = await promoteCandidate(
        pool,
        { candidateId, affectedTrades: ["environmental_remediation"], reviewedBy: "Amit" },
        deps(),
      );

      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT policy_code, jurisdiction, affected_trades, enforcement_date::text AS enforcement_date,
                source_code, source_document_number, source_url, published_on::text AS published_on,
                retrieved_at IS NOT NULL AS retrieved, embedding IS NOT NULL AS embedded
           FROM regulatory_policies WHERE id = $1::uuid`,
        [policyId],
      );
      expect(rows[0]).toMatchObject({
        policy_code: "US_FEDERAL_REGISTER:2026-21622",
        jurisdiction: "US-FEDERAL",
        affected_trades: ["environmental_remediation"],
        enforcement_date: "2026-11-23",
        source_document_number: "2026-21622",
        retrieved: true,
        embedded: true,
      });

      const [candidate] = await listCandidates(pool);
      expect(candidate).toMatchObject({ status: "promoted", reviewedBy: "Amit", promotedPolicyId: policyId });
    });

    it("refuses when the register stated no effective date and none was supplied", async () => {
      // An intimation tells suppliers this date. It cannot be guessed from the publication date.
      const candidateId = await pending({ effectiveOn: null });

      await expect(
        promoteCandidate(pool, { candidateId, affectedTrades: ["environmental_remediation"], reviewedBy: "Amit" }, deps()),
      ).rejects.toThrow(/states no effective date/);
    });

    it("accepts an enforcement date read off the document text", async () => {
      const candidateId = await pending({ effectiveOn: null });

      const policyId = await promoteCandidate(
        pool,
        {
          candidateId,
          affectedTrades: ["environmental_remediation"],
          enforcementDate: "2027-01-15",
          reviewedBy: "Amit",
        },
        deps(),
      );
      const { rows } = await pool.query<{ d: string }>(
        "SELECT enforcement_date::text AS d FROM regulatory_policies WHERE id = $1::uuid",
        [policyId],
      );
      expect(rows[0].d).toBe("2027-01-15");
    });

    it("refuses a promotion with no trades, which would match nobody", async () => {
      const candidateId = await pending();
      await expect(
        promoteCandidate(pool, { candidateId, affectedTrades: [], reviewedBy: "Amit" }, deps()),
      ).rejects.toThrow(/matches nobody/);
    });

    it("refuses an unattributed promotion", async () => {
      const candidateId = await pending();
      await expect(
        promoteCandidate(pool, { candidateId, affectedTrades: ["hvac"], reviewedBy: "  " }, deps()),
      ).rejects.toThrow(/name who made it/);
    });

    it("refuses a trade the vocabulary does not know, rather than storing free text", async () => {
      const candidateId = await pending();
      await expect(
        promoteCandidate(pool, { candidateId, affectedTrades: ["coal ash handling"], reviewedBy: "Amit" }, deps()),
      ).rejects.toThrow(/Unrecognised affected trade/);
    });

    it("refuses a jurisdiction with no boundary, which would reach nobody", async () => {
      const candidateId = await pending();
      await expect(
        promoteCandidate(
          pool,
          { candidateId, affectedTrades: ["hvac"], jurisdiction: "IN-MH", reviewedBy: "Amit" },
          deps(),
        ),
      ).rejects.toThrow(/no boundary/);
    });

    it("will not promote the same document twice", async () => {
      const candidateId = await pending();
      await promoteCandidate(pool, { candidateId, affectedTrades: ["hvac"], reviewedBy: "Amit" }, deps());

      await expect(
        promoteCandidate(pool, { candidateId, affectedTrades: ["plumbing"], reviewedBy: "Amit" }, deps()),
      ).rejects.toThrow(/already promoted/);
    });

    it("will not let a poll reopen a review, at the database level", async () => {
      const candidateId = await pending();
      await dismissCandidate(pool, candidateId, "Amit", "not our trades");

      await expect(
        pool.query("UPDATE policy_candidates SET status = 'new', reviewed_at = NULL WHERE id = $1::uuid", [
          candidateId,
        ]),
      ).rejects.toThrow(/a review is not revisited/);
    });
  });

  describe("dismissing", () => {
    it("demands a reason", async () => {
      await ingestDocuments(pool, SOURCE, [document()]);
      const [candidate] = await listCandidates(pool);
      await expect(dismissCandidate(pool, candidate.id, "Amit", "  ")).rejects.toThrow(/who decided and why/);
    });
  });

  describe("posture", () => {
    it("separates what a reviewer must look at from what triage set aside", async () => {
      await ingestDocuments(pool, SOURCE, [
        document(),
        document({ documentNumber: "fish", citations: [{ title: "50", part: "679", chapter: null }] }),
      ]);

      expect(await regulatoryPosture(pool)).toMatchObject({
        pending: 2,
        pendingReviewable: 1,
        promoted: 0,
        dismissed: 0,
        oldestPendingDate: "2026-10-22",
      });
    });
  });
});
