/**
 * The daily regulatory run: poll, then promote, with every failure written down.
 *
 * Registers are replaced by fakes, so nothing here touches a network. What is under test is the
 * behaviour a timer needs and a person at a terminal does not: that a failure on one register does
 * not stop the others, that no failure is swallowed, and that the specific failure the brief names —
 * a missing embedding key during promotion — fails the step instead of quietly leaving every
 * qualifying rule "waiting for review".
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EmbeddingProvider } from "@/lib/embeddings/provider";
import { createSyntheticEmbeddingProvider } from "@/lib/embeddings/synthetic";
import { readHeartbeats } from "@/lib/jobs/heartbeat";
import {
  isReviewGate,
  REVIEW_GATE_PREFIXES,
  runRegulatoryDaily,
  type SourceAdapter,
} from "@/lib/jobs/regulatory-daily";
import { assertNoFailedSteps, ScheduledStepsFailedError } from "@/lib/jobs/run-step";
import { silentLogger } from "@/lib/logger";
import { autoPromotePending } from "@/lib/regulatory/auto-promote";
import { ingestDocuments, listCandidates } from "@/lib/regulatory/candidates";
import type { RegulatoryDocument } from "@/lib/regulatory/federal-register";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

/** Names no state, cites a part the trade map is certain about, and states its date: promotable. */
const qualifying = (overrides: Partial<RegulatoryDocument> = {}): RegulatoryDocument => ({
  documentNumber: "2026-90001",
  title: "Standards for Owners and Operators of Underground Storage Tanks",
  abstract: "EPA is revising technical standards for underground storage tanks.",
  url: "https://www.federalregister.gov/documents/2026/11/02/2026-90001/x",
  publishedOn: "2026-11-02",
  effectiveOn: "2026-12-21",
  agencies: ["Environmental Protection Agency"],
  citations: [{ title: "40", part: "282", chapter: null }],
  raw: {},
  ...overrides,
});

const euAct = (): RegulatoryDocument => ({
  documentNumber: "32026R9999",
  title: "Commission Regulation (EU) 2026/9999 amending Annex II",
  abstract: null,
  url: "https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32026R9999",
  publishedOn: "2026-11-02",
  effectiveOn: "2026-11-23",
  agencies: ["European Union"],
  citations: [],
  raw: {},
});

const fixedEmbeddings = () => ({ provider: createSyntheticEmbeddingProvider(), canonicalWeight: 0.6 });

describe.skipIf(!hasTestDb)("the daily regulatory run", () => {
  let pool: Pool;

  const adapters = (overrides: Record<string, SourceAdapter> = {}): Record<string, SourceAdapter> => ({
    US_FEDERAL_REGISTER: { fetch: async () => [qualifying()] },
    EU_EURLEX: { fetch: async () => [euAct()] },
    ...overrides,
  });

  const run = (deps: Partial<Parameters<typeof runRegulatoryDaily>[0]> = {}) =>
    runRegulatoryDaily({
      pool,
      logger: silentLogger,
      adapters: adapters(),
      createEmbeddings: fixedEmbeddings,
      now: () => new Date("2026-11-05T11:00:00Z"),
      ...deps,
    });

  const beat = async (job: string) => (await readHeartbeats(pool)).find((entry) => entry.jobName === job);

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE policy_candidates, regulatory_policies, job_heartbeats CASCADE");
    await pool.query(
      `UPDATE regulatory_sources
          SET last_polled_at = NULL, last_document_date = NULL,
              enabled = (api_base IS NOT NULL), auto_promote = (code = 'US_FEDERAL_REGISTER')`,
    );
  });

  describe("a clean run", () => {
    it("polls every pollable register, then promotes, each with its own heartbeat", async () => {
      const result = await run();

      expect(result.failed).toEqual([]);
      expect(result.steps.map((s) => s.job)).toEqual(["poll:EU_EURLEX", "poll:US_FEDERAL_REGISTER", "auto-promote"]);
      for (const job of ["poll:EU_EURLEX", "poll:US_FEDERAL_REGISTER", "auto-promote"]) {
        const heartbeat = await beat(job);
        expect(heartbeat?.lastSuccessAt, job).not.toBeNull();
        expect(heartbeat?.consecutiveFailures, job).toBe(0);
      }
    });

    it("promotes what qualifies and leaves the EU act for a person", async () => {
      await run();

      const policies = await pool.query<{ policy_code: string; promoted_automatically: boolean }>(
        "SELECT policy_code, promoted_automatically FROM regulatory_policies",
      );
      expect(policies.rows).toEqual([{ policy_code: "US_FEDERAL_REGISTER:2026-90001", promoted_automatically: true }]);

      const eu = (await listCandidates(pool)).find((c) => c.sourceCode === "EU_EURLEX");
      expect(eu?.status).toBe("new");
    });

    it("counts only, never content, in a heartbeat's detail", async () => {
      await run();
      const detail = (await beat("poll:US_FEDERAL_REGISTER"))?.lastDetail ?? {};
      expect(detail).toMatchObject({ fetched: 1, inserted: 1 });
      expect(JSON.stringify(detail)).not.toMatch(/Underground|federalregister/);
    });

    it("moves the source's poll marker, so the freshness check sees it", async () => {
      await run();
      const { rows } = await pool.query<{ code: string; last_polled_at: Date | null; last_document_date: string | null }>(
        "SELECT code, last_polled_at, last_document_date::text FROM regulatory_sources WHERE code = 'US_FEDERAL_REGISTER'",
      );
      expect(rows[0].last_polled_at).not.toBeNull();
      expect(rows[0].last_document_date).toBe("2026-11-02");
    });

    it("is safe to run again: nothing duplicates and nothing decided is reopened", async () => {
      await run();
      const second = await run();

      expect(second.failed).toEqual([]);
      expect((await listCandidates(pool, { limit: 100 })).length).toBe(2);
      const policies = await pool.query("SELECT 1 FROM regulatory_policies");
      expect(policies.rowCount).toBe(1);
    });
  });

  describe("which sources it touches", () => {
    it("skips a register that is switched off, and never polls the manual ones", async () => {
      await pool.query("UPDATE regulatory_sources SET enabled = FALSE WHERE code = 'EU_EURLEX'");

      const result = await run();

      expect(result.steps.map((s) => s.job)).toEqual(["poll:US_FEDERAL_REGISTER", "auto-promote"]);
      expect(await beat("poll:EU_EURLEX")).toBeUndefined();
    });

    it("promotes only from sources with auto-promotion on", async () => {
      await pool.query("UPDATE regulatory_sources SET auto_promote = TRUE WHERE code = 'EU_EURLEX'");
      await pool.query("UPDATE regulatory_sources SET auto_promote = FALSE WHERE code = 'US_FEDERAL_REGISTER'");
      let embeddingsBuilt = false;

      const result = await run({
        createEmbeddings: () => {
          embeddingsBuilt = true;
          return fixedEmbeddings();
        },
      });

      // EU acts carry no citation the trade map can read, so nothing qualifies, and nothing from
      // the Federal Register is touched because its switch is off.
      expect(embeddingsBuilt).toBe(true);
      expect(result.failed).toEqual([]);
      expect(await pool.query("SELECT 1 FROM regulatory_policies").then((r) => r.rowCount)).toBe(0);
    });

    it("needs no embedding provider at all when no source has promotion on", async () => {
      await pool.query("UPDATE regulatory_sources SET auto_promote = FALSE");

      const result = await run({
        createEmbeddings: () => {
          throw new Error("should not be built");
        },
      });

      expect(result.failed).toEqual([]);
      expect((await beat("auto-promote"))?.lastDetail).toMatchObject({ sources: 0 });
    });
  });

  describe("the window it asks for", () => {
    it("starts thirty days back for a source that has never been polled", async () => {
      const seen: string[] = [];
      await run({ adapters: adapters({ US_FEDERAL_REGISTER: { fetch: async (_s, since) => (seen.push(since), []) } }) });
      expect(seen).toEqual(["2026-10-06"]);
    });

    it("resumes from the newest document it has already seen", async () => {
      await pool.query("UPDATE regulatory_sources SET last_document_date = '2026-10-30' WHERE code = 'US_FEDERAL_REGISTER'");
      const seen: string[] = [];
      await run({ adapters: adapters({ US_FEDERAL_REGISTER: { fetch: async (_s, since) => (seen.push(since), []) } }) });
      expect(seen).toEqual(["2026-10-30"]);
    });

    it("treats an empty answer as a successful poll", async () => {
      // A register that has nothing new today is working. Calling it a failure would page someone every weekend.
      await run({ adapters: adapters({ US_FEDERAL_REGISTER: { fetch: async () => [] } }) });
      expect((await beat("poll:US_FEDERAL_REGISTER"))?.lastSuccessAt).not.toBeNull();
    });
  });

  describe("an attempt is recorded before the work", () => {
    it("leaves an attempt with no success visible while the fetch is in flight", async () => {
      let during: { attempt: string | null; success: string | null } | undefined;
      await run({
        adapters: adapters({
          US_FEDERAL_REGISTER: {
            fetch: async () => {
              const heartbeat = await beat("poll:US_FEDERAL_REGISTER");
              during = { attempt: heartbeat?.lastAttemptAt ?? null, success: heartbeat?.lastSuccessAt ?? null };
              return [];
            },
          },
        }),
      });

      // The signature of a job that crashes: it said it started, and never said it finished.
      expect(during?.attempt).not.toBeNull();
      expect(during?.success).toBeNull();
    });
  });

  describe("a register that fails", () => {
    const down: SourceAdapter = {
      fetch: async () => {
        throw new Error("Federal Register returned 503");
      },
    };

    it("is recorded loudly, and does not stop the other register or the promotion", async () => {
      const result = await run({ adapters: adapters({ US_FEDERAL_REGISTER: down }) });

      expect(result.failed.map((s) => s.job)).toEqual(["poll:US_FEDERAL_REGISTER"]);
      expect(result.failed[0].error).toContain("503");
      expect((await beat("poll:EU_EURLEX"))?.consecutiveFailures).toBe(0);
      expect((await beat("auto-promote"))?.lastSuccessAt).not.toBeNull();

      const failing = await beat("poll:US_FEDERAL_REGISTER");
      expect(failing).toMatchObject({ consecutiveFailures: 1, lastSuccessAt: null });
      expect(failing?.lastError).toContain("503");
    });

    it("builds a streak across days and does not move the poll marker", async () => {
      await run({ adapters: adapters({ US_FEDERAL_REGISTER: down }) });
      await run({ adapters: adapters({ US_FEDERAL_REGISTER: down }) });

      expect((await beat("poll:US_FEDERAL_REGISTER"))?.consecutiveFailures).toBe(2);
      const { rows } = await pool.query("SELECT last_polled_at FROM regulatory_sources WHERE code = 'US_FEDERAL_REGISTER'");
      expect(rows[0].last_polled_at).toBeNull();
    });

    it("fails the job as a whole, so the queue records it and retries", async () => {
      const result = await run({ adapters: adapters({ US_FEDERAL_REGISTER: down }) });

      expect(() => assertNoFailedSteps(result.steps)).toThrow(ScheduledStepsFailedError);
      expect(() => assertNoFailedSteps(result.steps)).toThrow(/poll:US_FEDERAL_REGISTER/);
    });

    it("clears the streak when the register comes back", async () => {
      await run({ adapters: adapters({ US_FEDERAL_REGISTER: down }) });
      await run();

      expect(await beat("poll:US_FEDERAL_REGISTER")).toMatchObject({ consecutiveFailures: 0 });
    });

    it("treats a register with no adapter as a failure rather than skipping it", async () => {
      // Enabled and pollable but unreadable by this build: skipping would be the silent failure
      // the heartbeat exists to expose.
      const result = await run({ adapters: { US_FEDERAL_REGISTER: { fetch: async () => [] } } });

      expect(result.failed.map((s) => s.job)).toEqual(["poll:EU_EURLEX"]);
      expect(result.failed[0].error).toMatch(/no adapter/);
    });
  });

  describe("promotion, which is where a quiet failure is most tempting", () => {
    it("fails the step when the embedding key is missing, even with nothing waiting", async () => {
      const result = await run({
        adapters: adapters({ US_FEDERAL_REGISTER: { fetch: async () => [] } }),
        createEmbeddings: () => {
          throw new Error("OPENAI_API_KEY is required to generate embeddings");
        },
      });

      expect(result.failed.map((s) => s.job)).toEqual(["auto-promote"]);
      const heartbeat = await beat("auto-promote");
      expect(heartbeat).toMatchObject({ consecutiveFailures: 1, lastSuccessAt: null });
      expect(heartbeat?.lastError).toContain("OPENAI_API_KEY is required");
      // The polls still ran: a missing key must not take the registers down with it.
      expect((await beat("poll:US_FEDERAL_REGISTER"))?.lastSuccessAt).not.toBeNull();
    });

    it("fails the step when the provider breaks mid-run, instead of leaving a quiet 'left for review'", async () => {
      const broken: EmbeddingProvider = {
        model: "broken",
        dimensions: 1536,
        embed: async () => {
          throw new Error("embedding provider returned 429");
        },
      };

      const result = await run({ createEmbeddings: () => ({ provider: broken, canonicalWeight: 0.6 }) });

      expect(result.failed.map((s) => s.job)).toEqual(["auto-promote"]);
      expect(result.failed[0].error).toMatch(/not a review gate/);
      expect(result.failed[0].error).toContain("429");
      // Nothing was half-promoted: the candidate is still waiting, and so is no policy.
      expect((await listCandidates(pool)).find((c) => c.documentNumber === "2026-90001")?.status).toBe("new");
      expect(await pool.query("SELECT 1 FROM regulatory_policies").then((r) => r.rowCount)).toBe(0);
    });

    it("does not call a review gate a failure", async () => {
      // Held for a person is the gates doing their job. A run where all three are held is a success.
      const result = await run({
        adapters: adapters({
          US_FEDERAL_REGISTER: {
            fetch: async () => [
              qualifying({ documentNumber: "g1", title: "Nevada: Underground Storage Tank Program" }),
              qualifying({ documentNumber: "g2", effectiveOn: null }),
              qualifying({ documentNumber: "g3", citations: [{ title: "40", part: "180", chapter: null }] }),
            ],
          },
        }),
      });

      expect(result.failed).toEqual([]);
      expect((await beat("auto-promote"))?.lastDetail).toMatchObject({ promoted: 0, leftForReview: 3 });
    });
  });

  describe("the list of review gates is pinned to the real wording", () => {
    // `autoPromotePending` gives these reasons when it deliberately holds a candidate. If a reason is
    // reworded there, a gate would start being counted as a failure — or worse, a failure would
    // start being counted as a gate. Running each scenario against the real function is what stops that.
    const SCENARIOS: Array<[string, RegulatoryDocument]> = [
      ["names a state", qualifying({ documentNumber: "s1", title: "Montana: Underground Storage Tank Program" })],
      ["has no effective date", qualifying({ documentNumber: "s2", effectiveOn: null })],
      ["cites a part the map does not cover", qualifying({ documentNumber: "s3", citations: [{ title: "40", part: "180", chapter: null }] })],
      ["cites a part the map is only likely about", qualifying({ documentNumber: "s4", citations: [{ title: "2", part: "184", chapter: null }] })],
      ["has no citation at all", qualifying({ documentNumber: "s5", citations: [] })],
    ];

    it.each(SCENARIOS)("recognises the reason given when a document %s", async (_name, document) => {
      await ingestDocuments(pool, "US_FEDERAL_REGISTER", [document]);

      const result = await autoPromotePending(
        pool,
        { sourceCode: "US_FEDERAL_REGISTER", logger: silentLogger },
        { pool, embeddings: createSyntheticEmbeddingProvider(), canonicalWeight: 0.6 },
      );

      const item = result.items.find((entry) => entry.documentNumber === document.documentNumber);
      expect(item?.outcome).toBe("left_for_review");
      expect(isReviewGate(item?.reason ?? ""), `"${item?.reason}" should be a known review gate`).toBe(true);
    });

    it("does not mistake an ordinary error for a gate", () => {
      expect(isReviewGate("embedding provider returned 429")).toBe(false);
      expect(isReviewGate("Unrecognised affected trade(s): coal ash")).toBe(false);
      expect(isReviewGate("Jurisdiction \"US-MT\" has no boundary in jurisdiction_boundaries")).toBe(false);
    });

    it("lists exactly the gates, no more", () => {
      expect(REVIEW_GATE_PREFIXES).toHaveLength(5);
    });
  });
});
