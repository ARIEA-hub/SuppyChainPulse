/**
 * Prior consent (migration 0007 + lib/outreach/consent.ts): required before the first commercial
 * message to a recipient in Canada or Australia, not required in the US.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@/lib/logger";
import { suppressEmail, unsubscribeByToken } from "@/lib/outreach/compliance";
import {
  consentExpiry,
  hasActiveConsent,
  mayReceiveOutreach,
  recordConsent,
  withdrawConsent,
} from "@/lib/outreach/consent";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { executeSignalPipeline } from "@/lib/pipeline/matcher";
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

const SYDNEY = { lat: -33.8688, lng: 151.2093 };
const COLUMBUS_EMAIL = "us@contractor.example";
const SYDNEY_EMAIL = "au@contractor.example";

describe("consentExpiry", () => {
  const from = new Date("2026-01-01T00:00:00Z");

  it("time-limits the two bases CASL time-limits, and no others", () => {
    // s. 10(10): 2 years from the transaction, 6 months from an inquiry.
    expect(consentExpiry("implied_business_relationship", from)?.toISOString()).toBe("2028-01-01T00:00:00.000Z");
    expect(consentExpiry("implied_inquiry", from)?.toISOString()).toBe("2026-07-03T00:00:00.000Z");
    expect(consentExpiry("express", from)).toBeNull();
    expect(consentExpiry("implied_conspicuous_publication", from)).toBeNull();
  });
});

describe.skipIf(!hasTestDb)("outreach consent", () => {
  let pool: Pool;
  const config = loadPipelineConfig(TEST_OUTREACH_ENV);

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await truncateAll(pool);
    await pool.query("TRUNCATE consent_records, email_suppressions, unsubscribe_tokens CASCADE");
  });

  /** One signal in Sydney with one nearby contractor, i.e. a recipient CASL/Spam-Act rules cover. */
  async function australianContractor() {
    const signalId = await insertSignal(pool, { location: SYDNEY });
    const contractorId = await insertContractorNear(pool, signalId, {
      milesFromSignal: 5,
      embedding: vectorWithCosine(0.95),
      email: SYDNEY_EMAIL,
    });
    return { signalId, contractorId };
  }

  const run = (signalId: string, generator = new FakeCopyGenerator()) =>
    executeSignalPipeline({ signalId }, { pool, copyGenerator: generator, config, logger: silentLogger });

  const queue = async (signalId: string, contractorId: string) => {
    const { token, copy } = await compliantOutreach(pool, contractorId);
    return pool.query(
      `INSERT INTO matched_opportunities
         (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, disclosure_mode,
          match_status, generated_copy, unsubscribe_token)
       VALUES ($1, $2, 5, 0.9, 'high_priority', 'full', 'outreach_queued', $3, $4)`,
      [signalId, contractorId, copy, token],
    );
  };

  describe("countries that require consent before the first message", () => {
    it("refuses to queue to an Australian contractor with nothing on file", async () => {
      const { signalId, contractorId } = await australianContractor();

      await expect(queue(signalId, contractorId)).rejects.toThrow(/consent required: au@contractor.example is in AUS/);
    });

    it("allows it once express consent is recorded, and blocks it again when that is withdrawn", async () => {
      const { signalId, contractorId } = await australianContractor();
      await recordConsent(pool, {
        email: SYDNEY_EMAIL,
        contractorId,
        basis: "express",
        source: "web_form",
        evidence: "signup form submission 8842",
      });

      expect(await mayReceiveOutreach(pool, contractorId)).toBe(true);
      await queue(signalId, contractorId);

      await withdrawConsent(pool, SYDNEY_EMAIL);
      expect(await mayReceiveOutreach(pool, contractorId)).toBe(false);
    });

    it("stops relying on an existing business relationship once its two years are up", async () => {
      const { contractorId } = await australianContractor();
      const threeYearsAgo = new Date(Date.now() - 3 * 365 * 24 * 60 * 60 * 1000);

      await recordConsent(pool, {
        email: SYDNEY_EMAIL,
        contractorId,
        basis: "implied_business_relationship",
        source: "crm",
        evidence: "purchase order 2023-118",
        effectiveFrom: threeYearsAgo,
      });

      expect(await hasActiveConsent(pool, SYDNEY_EMAIL)).toBe(false);
    });

    it("keeps a relationship inside its window valid", async () => {
      const { contractorId } = await australianContractor();
      const lastYear = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);

      await recordConsent(pool, {
        email: SYDNEY_EMAIL,
        contractorId,
        basis: "implied_business_relationship",
        source: "crm",
        evidence: "purchase order 2025-441",
        effectiveFrom: lastYear,
      });

      expect(await hasActiveConsent(pool, SYDNEY_EMAIL)).toBe(true);
    });

    it("refuses a time-limited basis with no expiry, and consent with no evidence", async () => {
      await expect(
        pool.query(
          `INSERT INTO consent_records (email_normalized, basis, source, evidence)
           VALUES ($1, 'implied_inquiry', 'crm', 'call log 12')`,
          [SYDNEY_EMAIL],
        ),
      ).rejects.toMatchObject({ constraint: "consent_records_expiry_required" });

      await expect(
        recordConsent(pool, { email: SYDNEY_EMAIL, basis: "express", source: "web_form", evidence: "  " }),
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("does not require consent from a US contractor, which CAN-SPAM does not", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5, email: COLUMBUS_EMAIL });

      expect(await mayReceiveOutreach(pool, contractorId)).toBe(true);
      await queue(signalId, contractorId);
    });
  });

  describe("the matcher", () => {
    it("skips a contractor with no consent, counts it, and generates no copy", async () => {
      const { signalId } = await australianContractor();
      const generator = new FakeCopyGenerator();

      const result = await run(signalId, generator);

      expect(result).toMatchObject({ status: "success", matched: 0, consentBlocked: 1 });
      expect(generator.calls).toHaveLength(0);
    });

    it("matches the same contractor once consent is on file", async () => {
      const { signalId, contractorId } = await australianContractor();
      await recordConsent(pool, {
        email: SYDNEY_EMAIL,
        contractorId,
        basis: "implied_conspicuous_publication",
        source: "import:public-register",
        evidence: "https://example.invalid/register/8842 (address published, no no-solicitation notice)",
      });

      const result = await run(signalId);

      expect(result).toMatchObject({ status: "success", matched: 1, queued: 1, consentBlocked: 0 });
    });
  });

  describe("unsubscribing", () => {
    it("withdraws consent as well as suppressing the address, so deleting a suppression cannot revive it", async () => {
      const { signalId, contractorId } = await australianContractor();
      await recordConsent(pool, {
        email: SYDNEY_EMAIL,
        contractorId,
        basis: "express",
        source: "web_form",
        evidence: "signup form submission 8842",
      });
      await queue(signalId, contractorId);
      const { token } = await compliantOutreach(pool, contractorId);

      expect(await unsubscribeByToken(pool, token, "one_click")).toBe("unsubscribed");

      expect(await hasActiveConsent(pool, SYDNEY_EMAIL)).toBe(false);
      const { rows } = await pool.query("SELECT withdrawn_at IS NOT NULL AS withdrawn FROM consent_records");
      expect(rows).toEqual([{ withdrawn: true }]);
    });

    it("withdraws consent on any suppression, including a bounce", async () => {
      const { contractorId } = await australianContractor();
      await recordConsent(pool, {
        email: SYDNEY_EMAIL,
        contractorId,
        basis: "express",
        source: "web_form",
        evidence: "signup form submission 9001",
      });

      await suppressEmail(pool, SYDNEY_EMAIL, "hard_bounce", "test");

      expect(await hasActiveConsent(pool, SYDNEY_EMAIL)).toBe(false);
    });
  });
});
