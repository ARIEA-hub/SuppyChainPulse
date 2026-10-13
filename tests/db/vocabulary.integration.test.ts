/**
 * Migration 0005: database-enforced trade vocabulary, derived NAICS, embedding provenance, and the
 * documented upgrade path for databases holding legacy trade values.
 */
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "@/lib/db/migrate";
import { normalizeStoredTrades } from "@/lib/ingestion/trade-backfill";
import { silentLogger } from "@/lib/logger";
import { TRADE_CATEGORIES } from "@/lib/pipeline/normalizer";
import {
  COLUMBUS,
  createTestPool,
  hasTestDb,
  insertContractorNear,
  insertPolicy,
  insertSignal,
  resetSchema,
  truncateAll,
  vectorWithCosine,
} from "../helpers/db";

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "..", "..", "db", "migrations");
const VOCABULARY_MIGRATION = "0005_trade_vocabulary_and_embedding_provenance.sql";

describe.skipIf(!hasTestDb)("trade vocabulary and embedding provenance (0005)", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  describe("vocabulary", () => {
    beforeEach(async () => {
      await truncateAll(pool);
    });

    it("the SQL vocabulary is identical to TRADE_CATEGORIES in normalizer.ts", async () => {
      const { rows } = await pool.query("SELECT slug, naics, naics_title, label FROM trade_categories ORDER BY slug");
      const expected = Object.values(TRADE_CATEGORIES)
        .map((entry) => ({ slug: entry.slug, naics: entry.naics, naics_title: entry.naicsTitle, label: entry.label }))
        .sort((a, b) => a.slug.localeCompare(b.slug));

      expect(rows).toEqual(expected);
    });

    it.each([
      ["contractors.primary_trade", (signalId: string) => insertContractorNear(pool, signalId, { milesFromSignal: 5, primaryTrade: "general_plumbing" })],
      ["contractors.secondary_trades", (signalId: string) => insertContractorNear(pool, signalId, { milesFromSignal: 5, secondaryTrades: ["sparkies"] })],
      ["regulatory_policies.affected_trades", () => insertPolicy(pool, { affectedTrades: ["dirt work"] })],
    ])("rejects a non-canonical value in %s", async (_label, write) => {
      const signalId = await insertSignal(pool);

      await expect(write(signalId)).rejects.toMatchObject({ code: "23514" });
    });

    it("rejects a policy with no affected trades, which could never match anyone (0006)", async () => {
      await expect(insertPolicy(pool, { affectedTrades: [] })).rejects.toMatchObject({
        code: "23514",
        constraint: "regulatory_policies_affected_trades_nonempty",
      });
    });

    it("rejects a non-canonical signal trade", async () => {
      await expect(insertSignal(pool, { trades: ["HVAC"] })).rejects.toMatchObject({ code: "23514" });
    });

    it("derives canonical_naics from the trades and ignores a supplied value", async () => {
      const signalId = await insertSignal(pool, { trades: ["liquid_cooling", "electrical"] });
      const contractorId = await insertContractorNear(pool, signalId, {
        milesFromSignal: 5,
        primaryTrade: "hvac",
        secondaryTrades: ["site_preparation"],
      });
      const policyId = await insertPolicy(pool, { affectedTrades: ["environmental_remediation", "welding"] });
      await pool.query("UPDATE contractors SET canonical_naics = ARRAY['111111'] WHERE id = $1", [contractorId]);

      const naics = async (table: string, id: string) =>
        (await pool.query(`SELECT canonical_naics FROM ${table} WHERE id = $1`, [id])).rows[0].canonical_naics;
      expect(await naics("macro_signals", signalId)).toEqual(["238210", "238220"]);
      expect(await naics("contractors", contractorId)).toEqual(["238220", "238910"]);
      expect(await naics("regulatory_policies", policyId)).toEqual(["238190", "562910"]);
    });
  });

  describe("embedding provenance", () => {
    beforeEach(async () => {
      await truncateAll(pool);
    });

    it("is all-or-nothing", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5, space: null });

      await expect(
        pool.query("UPDATE contractors SET embedding_model = 'm' WHERE id = $1", [contractorId]),
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("a vector changed without new provenance is marked stale", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });
      await pool.query(
        `UPDATE contractors SET embedding_model = 'text-embedding-3-small', embedding_canonical_weight = 0.7,
                embedded_at = clock_timestamp() WHERE id = $1`,
        [contractorId],
      );

      await pool.query("UPDATE contractors SET embedding = $1::vector WHERE id = $2", [vectorWithCosine(0.5), contractorId]);

      const { rows } = await pool.query(
        "SELECT embedding_model, embedding_canonical_weight, embedded_at FROM contractors WHERE id = $1",
        [contractorId],
      );
      expect(rows[0]).toEqual({ embedding_model: null, embedding_canonical_weight: null, embedded_at: null });
    });

    it("a vector written together with provenance keeps it", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });

      await pool.query(
        `UPDATE contractors SET embedding = $1::vector, embedding_model = 'm', embedding_canonical_weight = 0.7,
                embedded_at = clock_timestamp() WHERE id = $2`,
        [vectorWithCosine(0.5), contractorId],
      );

      const { rows } = await pool.query("SELECT embedding_model FROM contractors WHERE id = $1", [contractorId]);
      expect(rows[0].embedding_model).toBe("m");
    });
  });

  describe("upgrading a database that holds legacy trade values", () => {
    let dir: string;
    // Shadows the outer pool. Dropping the schema drops and recreates the postgis extension, and
    // PostGIS caches operator lookups per backend connection: a connection that ran spatial queries
    // before the drop fails afterwards with "no spatial operator found". Each test therefore gets a
    // pool whose connections all post-date its own schema rebuild.
    let pool: Pool;

    beforeEach(async () => {
      if (pool) await pool.end();
      pool = createTestPool();
      // A fresh schema at 0004, before vocabulary enforcement existed.
      await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
      if (dir) await rm(dir, { recursive: true, force: true });
      dir = await mkdtemp(path.join(os.tmpdir(), "scp-0005-"));
      for (const file of await readdir(MIGRATIONS_DIR)) {
        if (file < VOCABULARY_MIGRATION) await copyFile(path.join(MIGRATIONS_DIR, file), path.join(dir, file));
      }
      await runMigrations(pool, dir, silentLogger);
    });

    afterAll(async () => {
      if (dir) await rm(dir, { recursive: true, force: true });
      await pool.end();
      // Leave the database fully migrated for the suites that follow, from a clean pool.
      const fresh = createTestPool();
      await resetSchema(fresh);
      await fresh.end();
    });

    async function seedLegacy(secondary: string[]): Promise<void> {
      await pool.query(
        `INSERT INTO macro_signals (pillar, title, allocated_budget, required_trades, location_point)
         VALUES ('ai_chips', 'Legacy signal', 1, ARRAY['HVAC', 'Liquid Cooling'],
                 ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography)`,
        [COLUMBUS.lng, COLUMBUS.lat],
      );
      await pool.query(
        `INSERT INTO contractors (company_name, primary_trade, secondary_trades, location_point, contact_email)
         VALUES ('Legacy Co', 'Liquid-Cooling', $1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, 'x@example.com')`,
        [secondary, COLUMBUS.lng, COLUMBUS.lat],
      );
      await pool.query(
        `INSERT INTO regulatory_policies (policy_code, title, jurisdiction, affected_trades, enforcement_date)
         VALUES ('LEGACY', 'Legacy rule', 'US-FEDERAL', ARRAY['dirt work'], '2027-01-01')`,
      );
    }

    async function applyVocabularyMigration() {
      await copyFile(path.join(MIGRATIONS_DIR, VOCABULARY_MIGRATION), path.join(dir, VOCABULARY_MIGRATION));
      return runMigrations(pool, dir, silentLogger);
    }

    it("refuses to apply while colloquial values remain, naming each one", async () => {
      await seedLegacy(["sparkies"]);

      const failure = await applyVocabularyMigration().catch((error: unknown) => error);

      expect((failure as Error).message).toMatch(/Unmapped trade values/);
      expect((failure as Error).message).toContain("contractors.secondary_trades = 'sparkies'");
      expect((failure as Error).message).toContain("regulatory_policies.affected_trades = 'dirt work'");
      // Mechanical variants are the migration's own job, so they are not reported.
      expect((failure as Error).message).not.toContain("HVAC");
    });

    it("applies cleanly after `trades:normalize`, with every value canonical", async () => {
      await seedLegacy(["sparkies"]);

      const report = await normalizeStoredTrades(pool);
      expect(report.unmapped).toEqual([]);
      await applyVocabularyMigration();

      const contractor = (await pool.query("SELECT primary_trade, secondary_trades, canonical_naics FROM contractors")).rows[0];
      const signal = (await pool.query("SELECT required_trades, canonical_naics FROM macro_signals")).rows[0];
      const policy = (await pool.query("SELECT affected_trades, canonical_naics FROM regulatory_policies")).rows[0];
      expect(contractor).toEqual({
        primary_trade: "liquid_cooling",
        secondary_trades: ["electrical"],
        canonical_naics: ["238210", "238220"],
      });
      expect(signal).toEqual({ required_trades: ["hvac", "liquid_cooling"], canonical_naics: ["238220"] });
      expect(policy).toEqual({ affected_trades: ["site_preparation"], canonical_naics: ["238910"] });
    });

    it("a dry run reports without writing", async () => {
      await seedLegacy(["sparkies"]);

      const report = await normalizeStoredTrades(pool, { dryRun: true });

      expect(report.changed.length).toBeGreaterThan(0);
      const { rows } = await pool.query("SELECT secondary_trades FROM contractors");
      expect(rows[0].secondary_trades).toEqual(["sparkies"]);
    });

    it("reports values even the lexicon cannot map, and the migration still refuses them", async () => {
      await seedLegacy(["underwater basket weaving"]);

      const report = await normalizeStoredTrades(pool);

      expect(report.unmapped).toEqual([
        expect.objectContaining({ table: "contractors", column: "secondary_trades", reason: "unknown: underwater basket weaving" }),
      ]);
      await expect(applyVocabularyMigration()).rejects.toThrow(/underwater basket weaving/);
    });
  });
});
