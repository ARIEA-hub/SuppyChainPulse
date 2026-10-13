/**
 * Outreach compliance (migration 0006 + lib/outreach): suppression list, unsubscribe tokens, the
 * database backstop on queued rows, the one-click endpoint, and how the matcher honours all of it.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { issueUnsubscribeTokens, suppressEmail, unsubscribeByToken } from "@/lib/outreach/compliance";
import { handleUnsubscribeGet, handleUnsubscribePost } from "@/lib/outreach/unsubscribe-handler";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { executeSignalPipeline } from "@/lib/pipeline/matcher";
import { silentLogger } from "@/lib/logger";
import {
  compliantOutreach,
  createTestPool,
  FakeCopyGenerator,
  hasTestDb,
  insertContractorNear,
  insertSignal,
  resetSchema,
  TEST_OUTREACH_ENV,
  truncateAll,
  vectorWithCosine,
} from "../helpers/db";

describe.skipIf(!hasTestDb)("outreach compliance", () => {
  let pool: Pool;
  const withSender = loadPipelineConfig(TEST_OUTREACH_ENV);
  const withoutSender = loadPipelineConfig({});

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await truncateAll(pool);
    await pool.query("TRUNCATE email_suppressions, unsubscribe_tokens CASCADE");
  });

  async function queuedRow(email = "a@contractor.example") {
    const signalId = await insertSignal(pool);
    const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5, email });
    const { token, copy } = await compliantOutreach(pool, contractorId);
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO matched_opportunities
         (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, disclosure_mode,
          match_status, generated_copy, unsubscribe_token)
       VALUES ($1, $2, 5, 0.9, 'high_priority', 'full', 'outreach_queued', $3, $4)
       RETURNING id`,
      [signalId, contractorId, copy, token],
    );
    return { signalId, contractorId, token, copy, matchId: rows[0].id };
  }

  const statusOf = async (matchId: string) =>
    (await pool.query("SELECT match_status FROM matched_opportunities WHERE id = $1", [matchId])).rows[0].match_status;

  describe("database backstop (0006)", () => {
    async function attempt(copy: string | null, token: string | null) {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });
      return pool.query(
        `INSERT INTO matched_opportunities
           (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, disclosure_mode,
            match_status, generated_copy, unsubscribe_token)
         VALUES ($1, $2, 5, 0.9, 'high_priority', 'full', 'outreach_queued', $3, $4)`,
        [signalId, contractorId, copy, token],
      );
    }

    it("refuses a queued row with no unsubscribe token", async () => {
      await expect(attempt("Subject: x\n\nbody", null)).rejects.toThrow(/no unsubscribe token/);
    });

    it("refuses a queued row whose copy does not contain its unsubscribe link", async () => {
      const [token] = (await issueUnsubscribeTokens(pool, ["estimator@example.com"])).values();
      await expect(attempt("Subject: x\n\nno footer here", token)).rejects.toThrow(/does not contain its unsubscribe link/);
    });

    it("refuses a token issued for a different address", async () => {
      const [token] = (await issueUnsubscribeTokens(pool, ["someone.else@example.com"])).values();
      await expect(attempt(`Subject: x\n\n${token}`, token)).rejects.toThrow(/different address/);
    });

    it("refuses to queue or send to a suppressed address", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5, email: "gone@contractor.example" });
      const { token, copy } = await compliantOutreach(pool, contractorId);
      await suppressEmail(pool, "Gone@Contractor.example ", "manual", "test");

      await expect(
        pool.query(
          `INSERT INTO matched_opportunities
             (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, disclosure_mode,
              match_status, generated_copy, unsubscribe_token)
           VALUES ($1, $2, 5, 0.9, 'high_priority', 'full', 'outreach_sent', $3, $4)`,
          [signalId, contractorId, copy, token],
        ),
      ).rejects.toThrow(/suppression list/);
    });

    it("withdraws pending outreach the moment an address is suppressed", async () => {
      const { matchId } = await queuedRow("later@contractor.example");

      await suppressEmail(pool, "later@contractor.example", "hard_bounce", "test");

      expect(await statusOf(matchId)).toBe("suppressed");
    });

    it("sends queued rows back for re-composition when the contractor's address changes", async () => {
      const { matchId, contractorId } = await queuedRow("old@contractor.example");

      await pool.query("UPDATE contractors SET contact_email = 'new@contractor.example' WHERE id = $1", [contractorId]);

      const { rows } = await pool.query("SELECT match_status, unsubscribe_token FROM matched_opportunities WHERE id = $1", [
        matchId,
      ]);
      expect(rows[0]).toEqual({ match_status: "detected", unsubscribe_token: null });
    });

    it("keeps opt-outs permanent but lets an operator lift a manual suppression", async () => {
      await suppressEmail(pool, "optout@contractor.example", "unsubscribe", "test");
      await suppressEmail(pool, "manual@contractor.example", "manual", "test");

      await expect(
        pool.query("DELETE FROM email_suppressions WHERE email_normalized = 'optout@contractor.example'"),
      ).rejects.toThrow(/cannot be deleted/);
      await expect(
        pool.query("UPDATE email_suppressions SET reason = 'manual' WHERE email_normalized = 'optout@contractor.example'"),
      ).rejects.toThrow(/cannot be deleted/);
      await pool.query("DELETE FROM email_suppressions WHERE email_normalized = 'manual@contractor.example'");
    });
  });

  describe("unsubscribe tokens and endpoint", () => {
    it("issues one stable token per address, case-insensitively", async () => {
      const first = await issueUnsubscribeTokens(pool, ["A@Contractor.example"]);
      const second = await issueUnsubscribeTokens(pool, ["a@contractor.example ", "b@contractor.example"]);

      expect(second.get("a@contractor.example")).toBe(first.get("a@contractor.example"));
      expect(second.size).toBe(2);
    });

    it("unsubscribes by token, idempotently, and ignores unknown or malformed tokens", async () => {
      const { token, matchId } = await queuedRow();

      expect(await unsubscribeByToken(pool, token, "test")).toBe("unsubscribed");
      expect(await unsubscribeByToken(pool, token, "test")).toBe("already_unsubscribed");
      expect(await unsubscribeByToken(pool, "3f2504e0-4f89-41d3-9a0c-0305e82c3301", "test")).toBe("unknown_token");
      expect(await unsubscribeByToken(pool, "not-a-token", "test")).toBe("unknown_token");
      expect(await statusOf(matchId)).toBe("suppressed");
    });

    it("honours an RFC 8058 one-click POST with a 200 and records its source", async () => {
      const { token } = await queuedRow();

      const response = await handleUnsubscribePost(
        new Request(`https://app.demo.example/api/unsubscribe?token=${token}`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "List-Unsubscribe=One-Click",
        }),
        pool,
      );

      expect(response.status).toBe(200);
      const { rows } = await pool.query("SELECT reason, source FROM email_suppressions");
      expect(rows).toEqual([{ reason: "unsubscribe", source: "one_click" }]);
    });

    it("handles the confirm-page form and redirects back to the page", async () => {
      const { token } = await queuedRow();

      const response = await handleUnsubscribePost(
        new Request("https://app.demo.example/api/unsubscribe", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token }).toString(),
        }),
        pool,
      );

      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("https://app.demo.example/unsubscribe?status=done");
    });

    it("never unsubscribes on GET, which link scanners issue", async () => {
      const { token } = await queuedRow();

      const response = handleUnsubscribeGet(new Request(`https://app.demo.example/api/unsubscribe?token=${token}`));

      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(`https://app.demo.example/unsubscribe?token=${token}`);
      expect((await pool.query("SELECT count(*)::int AS n FROM email_suppressions")).rows[0].n).toBe(0);
    });
  });

  describe("matcher", () => {
    async function signalWithContractor(email: string) {
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { milesFromSignal: 5, embedding: vectorWithCosine(0.95), email });
      return signalId;
    }

    const run = (signalId: string, config = withSender, generator = new FakeCopyGenerator()) =>
      executeSignalPipeline({ signalId }, { pool, copyGenerator: generator, config, logger: silentLogger });

    it("queues copy with the compliance footer and the recipient's own token", async () => {
      const signalId = await signalWithContractor("dispatch@contractor.example");

      await run(signalId);

      const { rows } = await pool.query(
        `SELECT mo.match_status, mo.generated_copy, ut.token, ut.email_normalized
           FROM matched_opportunities mo JOIN unsubscribe_tokens ut ON ut.token = mo.unsubscribe_token`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].match_status).toBe("outreach_queued");
      expect(rows[0].email_normalized).toBe("dispatch@contractor.example");
      expect(rows[0].generated_copy).toContain("commercial message (advertisement) from SupplyChainPulse Test Co.");
      expect(rows[0].generated_copy).toContain("100 Placeholder Way, Suite 200, Columbus, OH 43215");
      expect(rows[0].generated_copy).toContain(`https://app.demo.example/unsubscribe?token=${rows[0].token}`);
    });

    it("never matches a suppressed contractor, so no copy is even generated", async () => {
      const signalId = await signalWithContractor("optout@contractor.example");
      await suppressEmail(pool, "optout@contractor.example", "unsubscribe", "test");
      const generator = new FakeCopyGenerator();

      const result = await run(signalId, withSender, generator);

      expect(result).toMatchObject({ status: "success", matched: 0 });
      expect(generator.calls).toHaveLength(0);
    });

    it("queues nothing and generates no copy while no sender identity is configured", async () => {
      const signalId = await signalWithContractor("dispatch@contractor.example");
      const generator = new FakeCopyGenerator();

      const result = await run(signalId, withoutSender, generator);

      expect(result).toMatchObject({ status: "success", matched: 1, queued: 0, heldNoSender: 1 });
      expect(generator.calls).toHaveLength(0);
      const { rows } = await pool.query("SELECT match_status, generated_copy FROM matched_opportunities");
      expect(rows).toEqual([{ match_status: "detected", generated_copy: null }]);

      // Configuring the sender later is enough: the next run composes and queues it.
      await run(signalId, withSender, generator);
      expect((await pool.query("SELECT match_status FROM matched_opportunities")).rows[0].match_status).toBe(
        "outreach_queued",
      );
    });
  });
});
