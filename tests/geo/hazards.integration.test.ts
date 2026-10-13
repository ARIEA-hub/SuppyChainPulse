/**
 * Geographic hazard zones (migration 0009 + lib/geo/hazards.ts).
 *
 * The behaviour that matters most is the one that is easy to get wrong: a lane with no mapped path
 * is reported as unassessed, never as safe.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  assessRoute,
  excludedNodeIds,
  listActiveHazardZones,
  listNodeHazards,
  recordHazardZone,
  withdrawHazardZone,
} from "@/lib/geo/hazards";
import { createTestPool, hasTestDb, resetSchema, truncateAll } from "../helpers/db";

/** A square covering the Black Sea's western basin, roughly. Longitude first, as ST_MakePoint takes. */
const BLACK_SEA_RING = [
  [28.0, 43.0],
  [34.0, 43.0],
  [34.0, 46.5],
  [28.0, 46.5],
  [28.0, 43.0],
] as const;

/** Somewhere far away, for the lane that must come back clear. */
const GULF_RING = [
  [50.0, 24.0],
  [56.0, 24.0],
  [56.0, 28.0],
  [50.0, 28.0],
  [50.0, 24.0],
] as const;

describe.skipIf(!hasTestDb)("geographic hazard zones", () => {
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

  async function node(name: string, lon: number, lat: number): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO trade_nodes (node_name, country_code, facility_type, location_point)
       VALUES ($1, 'UKR', 'origin_supplier', ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography)
       RETURNING id`,
      [name, lon, lat],
    );
    return rows[0].id;
  }

  async function lane(
    origin: string,
    destination: string,
    path: ReadonlyArray<readonly [number, number]> | null,
  ): Promise<string> {
    const wkt = path === null ? null : `LINESTRING(${path.map(([lon, lat]) => `${lon} ${lat}`).join(",")})`;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO trade_lanes
         (origin_node_id, destination_node_id, freight_cost_per_unit, transit_days, tariff_rate, path_geom)
       VALUES ($1::uuid, $2::uuid, 10, 14, 0.05,
               CASE WHEN $3::text IS NULL THEN NULL ELSE ST_GeomFromText($3, 4326)::geography END)
       RETURNING id`,
      [origin, destination, wkt],
    );
    return rows[0].id;
  }

  const blackSea = (overrides: Partial<Parameters<typeof recordHazardZone>[1]> = {}) =>
    recordHazardZone(pool, {
      zoneCode: "JWC-2026-BLACK-SEA",
      name: "Black Sea listed area",
      hazardType: "conflict",
      severity: 5,
      source: "jwc_circular",
      sourceReference: "JWLA-035 (16 Sep 2026)",
      ring: BLACK_SEA_RING,
      enteredBy: "Risk Ops: test",
      ...overrides,
    });

  describe("recording a zone", () => {
    it("requires attribution and a citation, because a mis-digitised boundary reroutes real freight", async () => {
      await expect(blackSea({ enteredBy: "  " })).rejects.toThrow(/enteredBy/);
      await expect(blackSea({ sourceReference: "" })).rejects.toThrow(/sourceReference/);
    });

    it("refuses an unclosed or degenerate ring", async () => {
      await expect(blackSea({ ring: [[28, 43], [34, 43], [34, 46.5], [28, 46.4]] })).rejects.toThrow(/closed/);
      await expect(blackSea({ ring: [[28, 43], [34, 43], [28, 43]] })).rejects.toThrow(/at least four points/);
    });

    it("refuses a self-intersecting polygon, which would answer intersection queries wrongly", async () => {
      await expect(
        blackSea({ ring: [[28, 43], [34, 46.5], [34, 43], [28, 46.5], [28, 43]] }),
      ).rejects.toMatchObject({ constraint: "hazard_zone_valid" });
    });

    it("stores a multi-lobe area as several parts under one zone code", async () => {
      await blackSea();
      await blackSea({ partSeq: 2, name: "Sea of Azov", ring: GULF_RING });

      const zones = await listActiveHazardZones(pool);
      expect(zones).toHaveLength(2);
      expect(new Set(zones.map((zone) => zone.zoneCode))).toEqual(new Set(["JWC-2026-BLACK-SEA"]));
      expect(zones.map((zone) => zone.partSeq).sort()).toEqual([1, 2]);
    });

    it("excludes a withdrawn area from the active view but keeps its history", async () => {
      await blackSea();
      expect(await listActiveHazardZones(pool)).toHaveLength(1);

      expect(await withdrawHazardZone(pool, "JWC-2026-BLACK-SEA")).toBe(1);

      expect(await listActiveHazardZones(pool)).toHaveLength(0);
      const { rows } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM geographic_hazard_zones");
      expect(Number(rows[0].n)).toBe(1);
    });

    it("excludes an area that is not yet in force", async () => {
      await blackSea({ effectiveFrom: new Date(Date.now() + 86_400_000) });

      expect(await listActiveHazardZones(pool)).toHaveLength(0);
    });
  });

  describe("assessing a route", () => {
    it("flags the lane that crosses the zone and leaves the one that does not", async () => {
      await blackSea();
      const odesa = await node("Odesa", 30.73, 46.48);
      const istanbul = await node("Istanbul", 28.98, 41.01);
      const dubai = await node("Jebel Ali", 55.03, 25.01);
      const crossing = await lane(odesa, istanbul, [[30.73, 46.0], [29.5, 44.0], [28.98, 43.0]]);
      const elsewhere = await lane(istanbul, dubai, [[40.0, 35.0], [48.0, 30.0]]);

      const assessment = await assessRoute(pool, [crossing, elsewhere]);

      expect(assessment.hazards.map((hazard) => hazard.laneId)).toEqual([crossing]);
      expect(assessment.hazards[0]).toMatchObject({
        zoneCode: "JWC-2026-BLACK-SEA",
        hazardType: "conflict",
        severity: 5,
        sourceReference: "JWLA-035 (16 Sep 2026)",
      });
      expect(assessment.maxSeverity).toBe(5);
      expect(assessment.blocked).toBe(true);
      expect(assessment.unassessedLaneIds).toEqual([]);
    });

    it("reports a lane with no mapped path as unassessed, not clear", async () => {
      await blackSea();
      const odesa = await node("Odesa", 30.73, 46.48);
      const istanbul = await node("Istanbul", 28.98, 41.01);
      const unmapped = await lane(odesa, istanbul, null);

      const assessment = await assessRoute(pool, [unmapped]);

      expect(assessment.unassessedLaneIds).toEqual([unmapped]);
      expect(assessment.hazards).toEqual([]);
      // Unknown exposure is not a blocking severity, but it is visible to the caller.
      expect(assessment.blocked).toBe(false);
      expect(assessment.maxSeverity).toBeNull();
    });

    it("does not block below the configured severity", async () => {
      await blackSea({ severity: 2, hazardType: "navwarn" });
      const odesa = await node("Odesa", 30.73, 46.48);
      const istanbul = await node("Istanbul", 28.98, 41.01);
      const crossing = await lane(odesa, istanbul, [[30.73, 46.0], [28.98, 43.5]]);

      const assessment = await assessRoute(pool, [crossing]);

      expect(assessment.maxSeverity).toBe(2);
      expect(assessment.blocked).toBe(false);
      expect((await assessRoute(pool, [crossing], { blockAtSeverity: 2 })).blocked).toBe(true);
    });

    it("returns nothing for an empty route without touching the database", async () => {
      expect(await assessRoute(pool, [])).toEqual({
        maxSeverity: null,
        hazards: [],
        unassessedLaneIds: [],
        blocked: false,
      });
    });
  });

  describe("nodes inside a zone", () => {
    it("flags the node and offers it for exclusion from routing", async () => {
      await blackSea();
      const odesa = await node("Odesa", 30.73, 46.48);
      await node("Jebel Ali", 55.03, 25.01);

      const hazards = await listNodeHazards(pool);

      expect(hazards.map((hazard) => hazard.nodeId)).toEqual([odesa]);
      expect(hazards[0]).toMatchObject({ nodeName: "Odesa", severity: 5, hazardType: "conflict" });
      expect(await excludedNodeIds(pool)).toEqual([odesa]);
      expect(await excludedNodeIds(pool, { blockAtSeverity: 5 })).toEqual([odesa]);
    });

    it("excludes nothing when every zone is below the blocking severity", async () => {
      await blackSea({ severity: 3 });
      await node("Odesa", 30.73, 46.48);

      expect(await excludedNodeIds(pool)).toEqual([]);
      expect(await listNodeHazards(pool)).toHaveLength(1);
    });
  });

  describe("lane product scope", () => {
    it("accepts valid HS chapters and refuses impossible ones", async () => {
      const a = await node("A", 30.73, 46.48);
      const b = await node("B", 28.98, 41.01);
      const laneId = await lane(a, b, null);

      await pool.query("UPDATE trade_lanes SET hs_product_chapters = ARRAY[72, 73]::smallint[] WHERE id = $1", [laneId]);
      await expect(
        pool.query("UPDATE trade_lanes SET hs_product_chapters = ARRAY[0, 120]::smallint[] WHERE id = $1", [laneId]),
      ).rejects.toMatchObject({ constraint: "trade_lanes_hs_chapters_valid" });

      const { rows } = await pool.query<{ hs_product_chapters: number[] }>(
        "SELECT hs_product_chapters FROM trade_lanes WHERE id = $1",
        [laneId],
      );
      expect(rows[0].hs_product_chapters).toEqual([72, 73]);
    });
  });
});
