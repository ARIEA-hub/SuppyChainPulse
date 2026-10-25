/**
 * Authoritative jurisdiction geometry (migration 0003).
 *
 * Boundary mutations run inside a transaction that is always rolled back, so the reference fixture
 * set the other suites rely on is never altered.
 */
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@/lib/logger";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { executeSignalPipeline } from "@/lib/pipeline/matcher";
import {
  ACTIVE_SPACE,
  COLUMBUS,
  createTestPool,
  FakeCopyGenerator,
  hasTestDb,
  insertPolicy,
  insertSignal,
  recordFixtureScreening,
  resetSchema,
  truncateAll,
  vectorWithCosine,
} from "../helpers/db";

const PLACES = {
  columbus: { lng: COLUMBUS.lng, lat: COLUMBUS.lat }, // inside Franklin County
  delaware: { lng: -83.07, lat: 40.3 }, // Ohio, north of Franklin
  indiana: { lng: -86.16, lat: 39.77 }, // Indianapolis: US, not Ohio
  sydney: { lng: 151.21, lat: -33.87 }, // New South Wales
  toronto: { lng: -79.38, lat: 43.65 }, // outside every loaded boundary
  atlantic: { lng: -40.0, lat: 35.0 },
} as const;

type Place = keyof typeof PLACES;

async function insertContractorAt(
  db: Pool | PoolClient,
  name: string,
  place: Place,
  options: { trade?: string; supplied?: string } = {},
): Promise<string> {
  const { lng, lat } = PLACES[place];
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO contractors (company_name, primary_trade, embedding, location_point, contact_email, jurisdiction,
                              embedding_model, embedding_canonical_weight, embedded_at)
     VALUES ($1, $2, $3::vector, ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, 'bids@example.com', $6,
             $7, $8, clock_timestamp())
     RETURNING id`,
    [
      name,
      options.trade ?? "liquid_cooling",
      vectorWithCosine(0.9),
      lng,
      lat,
      options.supplied ?? null,
      ACTIVE_SPACE.model,
      ACTIVE_SPACE.canonicalWeight,
    ],
  );
  return rows[0].id;
}

async function jurisdictionOf(db: Pool | PoolClient, contractorId: string): Promise<string> {
  const { rows } = await db.query<{ jurisdiction: string }>("SELECT jurisdiction FROM contractors WHERE id = $1", [
    contractorId,
  ]);
  return rows[0].jurisdiction;
}

describe.skipIf(!hasTestDb)("jurisdiction boundaries — authoritative geometry", () => {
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

  /** Run `body` in a transaction that is always rolled back. */
  async function inRollback(body: (client: PoolClient) => Promise<void>): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await body(client);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  describe("reference fixture set", () => {
    it("loads valid, multi-polygon boundaries marked as fixtures", async () => {
      const { rows } = await pool.query(
        `SELECT jurisdiction_code, admin_level, source,
                ST_IsValid(boundary_geom::geometry) AS valid,
                GeometryType(boundary_geom::geometry) AS type
           FROM jurisdiction_boundaries ORDER BY jurisdiction_code`,
      );

      // India and the EU join the fixture set in 0024: without a jurisdiction to scope them to,
      // Indian rules and EU regulations have nowhere to go and reach nobody.
      expect(rows.map((r) => r.jurisdiction_code)).toEqual([
        "AU-NSW",
        "EU",
        "IN",
        "US-FEDERAL",
        "US-OH",
        "US-OH-FRANKLIN",
      ]);
      expect(rows.every((r) => r.valid && r.type === "MULTIPOLYGON" && r.source === "reference_fixture")).toBe(true);
    });

    it("rejects a self-intersecting boundary rather than storing geometry that answers wrongly", async () => {
      await inRollback(async (client) => {
        await expect(
          client.query(
            `INSERT INTO jurisdiction_boundaries (jurisdiction_code, name, admin_level, country_code, source, boundary_geom)
             VALUES ('BOWTIE', 'Bow tie', 3, 'USA', 'reference_fixture',
                     ST_Multi(ST_GeomFromText('POLYGON((-83 40,-82 41,-82 40,-83 41,-83 40))', 4326))::geography)`,
          ),
        ).rejects.toMatchObject({ code: "23514" });
      });
    });
  });

  describe("resolution on write", () => {
    it.each([
      ["columbus", "US-OH-FRANKLIN"],
      ["delaware", "US-OH"],
      ["indiana", "US-FEDERAL"],
      ["sydney", "AU-NSW"],
    ] as const)("a contractor in %s resolves to the most specific boundary, %s", async (place, expected) => {
      const id = await insertContractorAt(pool, `Co in ${place}`, place);

      expect(await jurisdictionOf(pool, id)).toBe(expected);
    });

    it.each(["toronto", "atlantic"] as const)(
      "refuses a contractor in %s, outside every boundary (fail closed)",
      async (place) => {
        const failure = await insertContractorAt(pool, "Nowhere Co", place).catch((error: unknown) => error);

        expect(failure).toMatchObject({ code: "23502" });
        expect((failure as Error).message).toMatch(/lies outside every loaded jurisdiction boundary/);
      },
    );

    it("ignores a writer-supplied jurisdiction: the geometry is the authority", async () => {
      const id = await insertContractorAt(pool, "Spoofing Co", "columbus", { supplied: "AU-NSW" });

      expect(await jurisdictionOf(pool, id)).toBe("US-OH-FRANKLIN");
    });

    it("re-resolves when a contractor moves", async () => {
      const id = await insertContractorAt(pool, "Moving Co", "columbus");

      await pool.query(
        "UPDATE contractors SET location_point = ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography WHERE id = $3",
        [PLACES.indiana.lng, PLACES.indiana.lat, id],
      );

      expect(await jurisdictionOf(pool, id)).toBe("US-FEDERAL");
    });

    it("refuses to move a contractor outside coverage", async () => {
      const id = await insertContractorAt(pool, "Emigrating Co", "columbus");

      await expect(
        pool.query(
          "UPDATE contractors SET location_point = ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography WHERE id = $3",
          [PLACES.toronto.lng, PLACES.toronto.lat, id],
        ),
      ).rejects.toMatchObject({ code: "23502" });
    });
  });

  describe("boundary changes keep contractors consistent", () => {
    it("a newly loaded, more specific boundary reassigns the contractors inside it", async () => {
      await inRollback(async (client) => {
        const id = await insertContractorAt(client, "Indy Co", "indiana");
        expect(await jurisdictionOf(client, id)).toBe("US-FEDERAL");

        await client.query(
          `INSERT INTO jurisdiction_boundaries (jurisdiction_code, name, admin_level, country_code, source, boundary_geom)
           VALUES ('US-IN', 'Indiana (coarse)', 1, 'USA', 'reference_fixture',
                   ST_Multi(ST_GeomFromText('POLYGON((-88.1 37.8,-84.8 37.8,-84.8 41.8,-88.1 41.8,-88.1 37.8))', 4326))::geography)`,
        );

        expect(await jurisdictionOf(client, id)).toBe("US-IN");
      });
    });

    it("removing a county falls back to the enclosing state", async () => {
      await inRollback(async (client) => {
        const id = await insertContractorAt(client, "Columbus Co", "columbus");

        await client.query("DELETE FROM jurisdiction_boundaries WHERE jurisdiction_code = 'US-OH-FRANKLIN'");

        expect(await jurisdictionOf(client, id)).toBe("US-OH");
      });
    });

    it("refuses a boundary change that would leave a contractor outside all coverage", async () => {
      await inRollback(async (client) => {
        await insertContractorAt(client, "Sydney Co", "sydney");

        await expect(
          client.query("DELETE FROM jurisdiction_boundaries WHERE jurisdiction_code = 'AU-NSW'"),
        ).rejects.toMatchObject({ code: "23502" });
      });
    });

    it("refuses to delete a boundary a policy is scoped to", async () => {
      await inRollback(async (client) => {
        await client.query(
          `INSERT INTO regulatory_policies (policy_code, title, jurisdiction, affected_trades, enforcement_date)
           VALUES ('OH_RULE', 'Ohio rule', 'US-OH-FRANKLIN', ARRAY['liquid_cooling'], '2027-01-01')`,
        );

        await expect(
          client.query("DELETE FROM jurisdiction_boundaries WHERE jurisdiction_code = 'US-OH-FRANKLIN'"),
        ).rejects.toMatchObject({ code: "23503" });
      });
    });
  });

  describe("policies must be scoped to geometry", () => {
    it("rejects a policy naming a jurisdiction with no boundary", async () => {
      await expect(insertPolicy(pool, { jurisdiction: "US-ATLANTIS" })).rejects.toMatchObject({ code: "23503" });
    });

    it("keeps contractors.jurisdiction NOT NULL at the schema level", async () => {
      const { rows } = await pool.query(
        "SELECT is_nullable FROM information_schema.columns WHERE table_name = 'contractors' AND column_name = 'jurisdiction'",
      );
      expect(rows[0].is_nullable).toBe("NO");
    });
  });

  describe("policy scoping in the pipeline", () => {
    const config = loadPipelineConfig({});

    async function noticesFor(policyJurisdiction: string, places: Place[]): Promise<string[]> {
      const signalId = await insertSignal(pool, { visible: false });
      for (const place of places) {
        // The sanctions gate (0008) skips unscreened contractors, so record a clear result.
        const id = await insertContractorAt(pool, `Co in ${place}`, place);
        await recordFixtureScreening(pool, id, "clear");
      }
      await insertPolicy(pool, { jurisdiction: policyJurisdiction });

      await executeSignalPipeline(
        { signalId },
        { pool, copyGenerator: new FakeCopyGenerator(), config, logger: silentLogger },
      );

      const { rows } = await pool.query<{ company_name: string }>(
        `SELECT c.company_name FROM matched_opportunities m JOIN contractors c ON c.id = m.contractor_id
          WHERE m.signal_id = $1 AND m.disclosure_mode = 'policy_only' ORDER BY c.company_name`,
        [signalId],
      );
      return rows.map((row) => row.company_name);
    }

    it("a federal policy reaches county-level contractors (jurisdictions nest)", async () => {
      // Comparing the contractor's most-specific code with 'US-FEDERAL' by string would reach nobody.
      expect(await noticesFor("US-FEDERAL", ["columbus", "delaware", "indiana"])).toEqual([
        "Co in columbus",
        "Co in delaware",
        "Co in indiana",
      ]);
    });

    it("a state policy reaches only contractors inside that state", async () => {
      expect(await noticesFor("US-OH", ["columbus", "delaware", "indiana"])).toEqual([
        "Co in columbus",
        "Co in delaware",
      ]);
    });

    it("never degrades to trade-only: a matching trade outside the boundary is not notified", async () => {
      expect(await noticesFor("US-FEDERAL", ["sydney"])).toEqual([]);
    });
  });
});
