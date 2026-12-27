import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "@/lib/db/migrate";
import { silentLogger } from "@/lib/logger";
import {
  createTestPool,
  hasTestDb,
  insertContractorNear,
  insertSignal,
  resetSchema,
  truncateAll,
} from "../helpers/db";

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "..", "..", "db", "migrations");

describe.skipIf(!hasTestDb)("schema + migration runner", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await truncateAll(pool);
  });

  it("creates the six spec §6 tables plus the migration ledger", async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
    );
    const tables = rows.map((r) => r.table_name);
    for (const expected of [
      "macro_signals",
      "contractors",
      "regulatory_policies",
      "trade_nodes",
      "trade_lanes",
      "matched_opportunities",
      "schema_migrations",
    ]) {
      expect(tables).toContain(expected);
    }
  });

  it("enables PostGIS and pgvector, with 1536-dim vectors and 4326 geography columns", async () => {
    const ext = await pool.query<{ extname: string }>("SELECT extname FROM pg_extension");
    expect(ext.rows.map((r) => r.extname)).toEqual(expect.arrayContaining(["postgis", "vector"]));

    const geo = await pool.query<{ f_table_name: string; srid: number; type: string }>(
      "SELECT f_table_name, srid, type FROM geography_columns WHERE f_table_schema = 'public' ORDER BY 1",
    );
    expect(geo.rows).toEqual([
      { f_table_name: "active_geographic_hazard_zones", srid: 4326, type: "Polygon" },
      { f_table_name: "chokepoints", srid: 4326, type: "Point" },
      { f_table_name: "contractors", srid: 4326, type: "Point" },
      { f_table_name: "geographic_hazard_zones", srid: 4326, type: "Polygon" },
      { f_table_name: "jurisdiction_boundaries", srid: 4326, type: "MultiPolygon" },
      { f_table_name: "macro_signals", srid: 4326, type: "Point" },
      { f_table_name: "places", srid: 4326, type: "Point" },
      { f_table_name: "ports", srid: 4326, type: "Point" },
      { f_table_name: "trade_lanes", srid: 4326, type: "LineString" },
      { f_table_name: "trade_nodes", srid: 4326, type: "Point" },
    ]);

    const vec = await pool.query<{ table_name: string; type: string }>(
      `SELECT c.relname AS table_name, format_type(a.atttypid, a.atttypmod) AS type
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        WHERE a.attname = 'embedding' AND c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
        ORDER BY 1`,
    );
    expect(vec.rows).toEqual([
      { table_name: "contractors", type: "vector(1536)" },
      { table_name: "macro_signals", type: "vector(1536)" },
      { table_name: "regulatory_policies", type: "vector(1536)" },
    ]);
  });

  it("creates the GiST, GIN and HNSW indexes", async () => {
    const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'",
    );
    const def = (name: string) => rows.find((r) => r.indexname === name)?.indexdef ?? "";
    expect(def("idx_macro_signals_geo")).toMatch(/USING gist/);
    expect(def("idx_contractors_geo")).toMatch(/USING gist/);
    expect(def("idx_contractors_trades")).toMatch(/USING gin/);
    for (const name of ["idx_macro_signals_embedding", "idx_contractors_embedding", "idx_regulatory_policies_embedding"]) {
      expect(def(name)).toMatch(/USING hnsw .*vector_cosine_ops/);
    }
  });

  it("makes the 100-mile ST_DWithin predicate index-assisted (the 'R-Tree' the spec relies on)", async () => {
    const client = await pool.connect();
    try {
      await client.query("SET enable_seqscan = off"); // tables are empty; force the planner to show its index choice
      const plan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN SELECT 1 FROM contractors
          WHERE ST_DWithin(location_point, ST_SetSRID(ST_MakePoint(-82.9988, 39.9612), 4326)::geography, 160934)`,
      );
      expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain("idx_contractors_geo");
    } finally {
      client.release();
    }
  });

  describe("constraints", () => {
    it("rejects an unknown pillar, an empty required_trades array and a negative budget", async () => {
      await expect(insertSignal(pool, { pillar: "crypto_mining" })).rejects.toMatchObject({ code: "23514" });
      await expect(insertSignal(pool, { trades: [] })).rejects.toMatchObject({ code: "23514" });
      await expect(insertSignal(pool, { budget: -1 })).rejects.toMatchObject({ code: "23514" });
    });

    it("allows only one match row per (signal, contractor)", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });
      const insert = () =>
        pool.query(
          `INSERT INTO matched_opportunities
             (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier)
           VALUES ($1, $2, 5, 0.9, 'high_priority')`,
          [signalId, contractorId],
        );
      await insert();
      await expect(insert()).rejects.toMatchObject({ code: "23505" });
    });

    it("cascades: deleting a signal or contractor removes its matches", async () => {
      const signalId = await insertSignal(pool);
      // Unscreened on purpose: screening results are append-only evidence, so a screened
      // contractor cannot be hard-deleted (deactivate it instead).
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5, screening: "none" });
      await pool.query(
        `INSERT INTO matched_opportunities
           (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier)
         VALUES ($1, $2, 5, 0.9, 'high_priority')`,
        [signalId, contractorId],
      );
      await pool.query("DELETE FROM contractors WHERE id = $1", [contractorId]);
      const { rows } = await pool.query("SELECT 1 FROM matched_opportunities");
      expect(rows).toHaveLength(0);
    });

    it("rejects a score outside [-1, 1] and an invalid tier or status", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });
      const attempt = (score: string, tier: string, status: string) =>
        pool.query(
          `INSERT INTO matched_opportunities
             (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, match_status)
           VALUES ($1, $2, 5, ${score}, '${tier}', '${status}')`,
          [signalId, contractorId],
        );
      await expect(attempt("1.5", "high_priority", "detected")).rejects.toMatchObject({ code: "23514" });
      await expect(attempt("0.9", "gold", "detected")).rejects.toMatchObject({ code: "23514" });
      await expect(attempt("0.9", "high_priority", "shipped")).rejects.toMatchObject({ code: "23514" });
    });

    it("rejects a trade lane that loops back to its own node or omits an endpoint", async () => {
      const { rows } = await pool.query<{ id: string }>(
        "INSERT INTO trade_nodes (node_name, country_code, facility_type) VALUES ('Mumbai', 'IN', 'origin_supplier') RETURNING id",
      );
      const node = rows[0].id;
      const lane = (origin: string | null, destination: string | null) =>
        pool.query(
          "INSERT INTO trade_lanes (origin_node_id, destination_node_id, freight_cost_per_unit, transit_days) VALUES ($1, $2, 5, 10)",
          [origin, destination],
        );
      await expect(lane(node, node)).rejects.toMatchObject({ code: "23514" });
      await expect(lane(node, null)).rejects.toMatchObject({ code: "23502" });
    });
  });

  describe("migration runner", () => {
    it("is idempotent: a second run applies nothing", async () => {
      const result = await runMigrations(pool, MIGRATIONS_DIR, silentLogger);
      expect(result.applied).toEqual([]);
      expect(result.skipped).toEqual([
        "0001_init_schema.sql",
        "0002_asymmetric_disclosure.sql",
        "0003_jurisdiction_boundaries.sql",
        "0004_trade_normalization.sql",
        "0005_trade_vocabulary_and_embedding_provenance.sql",
        "0006_outreach_compliance_and_policy_trades.sql",
        "0007_outreach_consent.sql",
        "0008_sanctions_screening.sql",
        "0009_trade_lane_geometry_and_hazards.sql",
        "0010_calibration_ledger.sql",
        "0011_match_verifications.sql",
        "0012_high_band_verification.sql",
        "0013_append_only_allows_cascade.sql",
        "0014_match_embedding_space.sql",
        "0015_counterparties_and_places.sql",
        "0016_ports_and_activity.sql",
        "0017_port_share_units.sql",
        "0018_widen_locode.sql",
        "0019_encrypt_identifiers.sql",
        "0020_supplier_capabilities.sql",
        "0021_email_delivery.sql",
        "0022_regulatory_sources.sql",
        "0023_auto_promotion_and_more_sources.sql",
        "0024_india_and_eu_jurisdictions.sql",
        "0025_job_heartbeats.sql",
        "0026_research_and_claim_checks.sql",
        "0027_learning_loop.sql",
        "0028_approval_reason.sql",
        "0029_approval_overrides.sql",
        "0030_company_profiles.sql",
        "0031_exposure_log.sql",
        "0032_outcome_events.sql",
        "0033_first_seen.sql",
        "0034_safe_to_say.sql",
        "0035_feedback_events.sql",
      ]);
    });

    it("refuses to continue if an already-applied migration was edited", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "scp-migrations-"));
      try {
        await copyFile(path.join(MIGRATIONS_DIR, "0001_init_schema.sql"), path.join(dir, "0001_init_schema.sql"));
        const original = await readFile(path.join(dir, "0001_init_schema.sql"), "utf8");
        await writeFile(path.join(dir, "0001_init_schema.sql"), `${original}\n-- tampered\n`);
        await expect(runMigrations(pool, dir, silentLogger)).rejects.toThrow(/checksum mismatch/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("rolls a failing migration back completely and leaves the ledger untouched", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "scp-migrations-"));
      try {
        await writeFile(
          path.join(dir, "0002_broken.sql"),
          "CREATE TABLE half_applied (id int);\nSELECT 1/0;\n",
        );
        await expect(runMigrations(pool, dir, silentLogger)).rejects.toThrow(/0002_broken\.sql failed/);
        const table = await pool.query("SELECT to_regclass('public.half_applied') AS t");
        expect(table.rows[0].t).toBeNull();
        const ledger = await pool.query("SELECT filename FROM schema_migrations WHERE filename = '0002_broken.sql'");
        expect(ledger.rows).toHaveLength(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});
