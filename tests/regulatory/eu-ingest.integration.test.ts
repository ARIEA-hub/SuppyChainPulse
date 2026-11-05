/**
 * EU acts through the candidate queue: what triage does to the queue a reviewer actually sees.
 *
 * The first poll put all nine acts in front of a reviewer. These tests pin the three things that
 * change that — acts that are plainly not this platform's drop out of the default view, nothing is
 * deleted by being triaged out, and an act that cannot be classified is kept rather than hidden.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dismissCandidate, ingestDocuments, listCandidates, regulatoryPosture } from "@/lib/regulatory/candidates";
import { withClassification } from "@/lib/regulatory/eu-classification";
import type { RegulatoryDocument } from "@/lib/regulatory/federal-register";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

const SOURCE = "EU_EURLEX";

const act = (celex: string, title: string): RegulatoryDocument => ({
  documentNumber: celex,
  title,
  abstract: null,
  url: `https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:${celex}`,
  publishedOn: "2026-09-16",
  effectiveOn: "2026-10-22",
  agencies: ["European Union"],
  citations: [],
  raw: {},
});

/** The three acts inspected live on 2026-11-05, with the codes CELLAR returned for them. */
const CUSTOMS = withClassification(act("32026R2108", "Regulation (EU) 2026/2108 on customs information systems"), {
  directory: [
    { code: "0220", label: "Basic customs instruments" },
    { code: "021010", label: "Common customs territory" },
  ],
  eurovoc: [{ id: "3156", label: "customs regulations" }],
});
const FOOD = withClassification(act("32026R2289", "Commission Regulation (EU) 2026/2289 amending Annex II"), {
  directory: [
    { code: "133014", label: "Foodstuffs" },
    { code: "035020", label: "Plant health" },
  ],
  eurovoc: [{ id: "2357", label: "pesticide" }],
});
const AIRLINE = withClassification(act("32026R2202", "Regulation (EU) 2026/2202 on air passenger rights"), {
  directory: [
    { code: "152040", label: "Protection of economic interests" },
    { code: "074020", label: "Market operation" },
  ],
  eurovoc: [{ id: "3125", label: "airline" }],
});
// Built the way the adapter builds it, so this tests what is really ingested.
const UNCLASSIFIED = withClassification(act("32026R2999", "Regulation (EU) 2026/2999 the register has not classified yet"), undefined);

describe.skipIf(!hasTestDb)("EU acts in the candidate queue", () => {
  let pool: Pool;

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

  it("stores each act's verdict and the reason for it", async () => {
    await ingestDocuments(pool, SOURCE, [CUSTOMS, FOOD, AIRLINE, UNCLASSIFIED]);

    const byNumber = Object.fromEntries((await listCandidates(pool, { limit: 20 })).map((c) => [c.documentNumber, c]));
    expect(byNumber["32026R2108"]).toMatchObject({ scope: "in_scope" });
    expect(byNumber["32026R2108"].scopeReason).toContain("02.20 Basic customs instruments");
    expect(byNumber["32026R2289"]).toMatchObject({ scope: "out_of_scope" });
    expect(byNumber["32026R2202"].scope).toBe("unknown");
    expect(byNumber["32026R2999"]).toMatchObject({ scope: "unknown" });
    expect(byNumber["32026R2999"].scopeReason).toMatch(/No directory code/);
  });

  it("thins the queue a reviewer sees, which is what the first poll lacked", async () => {
    await ingestDocuments(pool, SOURCE, [CUSTOMS, FOOD, AIRLINE, UNCLASSIFIED]);

    const reviewable = await listCandidates(pool, { reviewableOnly: true, limit: 20 });

    expect(reviewable.map((c) => c.documentNumber).sort()).toEqual(["32026R2108", "32026R2202", "32026R2999"]);
    expect(await regulatoryPosture(pool)).toMatchObject({ pending: 4, pendingReviewable: 3 });
  });

  it("hides rather than deletes: the triaged-out act is still there to be found", async () => {
    await ingestDocuments(pool, SOURCE, [FOOD]);

    expect(await listCandidates(pool, { reviewableOnly: true })).toHaveLength(0);
    expect(await listCandidates(pool)).toHaveLength(1);
  });

  it("keeps an unclassified act in the reviewable queue", async () => {
    await ingestDocuments(pool, SOURCE, [UNCLASSIFIED]);
    expect(await listCandidates(pool, { reviewableOnly: true })).toHaveLength(1);
  });

  it("reclassifies an act nobody has reviewed once the register has classified it", async () => {
    // Directory codes can arrive after the act does. An unreviewed candidate is refreshed, so it
    // moves out of the queue when the classification lands instead of staying there forever.
    await ingestDocuments(pool, SOURCE, [act("32026R2289", "Commission Regulation (EU) 2026/2289 amending Annex II")]);
    expect((await listCandidates(pool))[0].scope).toBe("unknown");

    await ingestDocuments(pool, SOURCE, [FOOD]);

    expect((await listCandidates(pool))[0].scope).toBe("out_of_scope");
  });

  it("leaves a decided act's verdict alone", async () => {
    await ingestDocuments(pool, SOURCE, [AIRLINE]);
    const [candidate] = await listCandidates(pool);
    await dismissCandidate(pool, candidate.id, "Amit", "consumer rights, not our trades");

    // The same act arrives again, now carrying codes that would triage it out of scope.
    await ingestDocuments(pool, SOURCE, [{ ...FOOD, documentNumber: AIRLINE.documentNumber }]);

    expect((await listCandidates(pool))[0]).toMatchObject({ status: "dismissed", scope: "unknown" });
  });

  it("does not auto-promote an EU act, whatever its verdict", async () => {
    // EU auto-promotion is not built: a CELEX number tells the CFR trade map nothing.
    const { rows } = await pool.query<{ auto_promote: boolean }>(
      "SELECT auto_promote FROM regulatory_sources WHERE code = 'EU_EURLEX'",
    );
    expect(rows[0].auto_promote).toBe(false);
  });
});
