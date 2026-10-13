/**
 * Geographic hazard zones: reading them, and judging routes against them.
 *
 * Zones are polygons an operator loads from a cited source — a Joint War Committee circular, a
 * NAVAREA warning, a sanctions programme's geographic scope. Nothing here fetches or parses those:
 * the authoritative war-risk list is published as PDF prose a few times a year, so a human converts
 * it and signs the insert (see the manual protocol). What this module does is answer, cheaply and
 * honestly, which nodes and lanes touch an active zone.
 *
 * Two properties the callers depend on:
 *
 *   - **Unassessed is not clear.** A lane whose `path_geom` is NULL cannot be judged, and is
 *     reported as such rather than counted as safe. `assessRoute` surfaces those lanes separately so
 *     a caller can refuse to price a route it cannot see.
 *   - **`NOT ST_Intersects`, never `ST_Disjoint`.** PostGIS documents ST_Disjoint for `geometry`
 *     only and states that it uses no index; every spatial column here is `geography`.
 *
 * Hazard zones deliberately live in their own table, never in `jurisdiction_boundaries`: that table
 * drives `resolve_jurisdiction` (most specific boundary wins), re-derives every contractor's
 * jurisdiction on each write, and refuses any load that leaves a contractor uncovered.
 */
import type { Pool, PoolClient } from "pg";

export type HazardType = "conflict" | "sanctions_restriction" | "navwarn" | "piracy" | "port_closure" | "other";
export type HazardSource = "jwc_circular" | "navarea_warning" | "ofac_program" | "operator_manual" | "other";

/** Severity at or above which a route through the zone is treated as impassable rather than flagged. */
export const DEFAULT_BLOCK_AT_SEVERITY = 4;

export interface HazardZone {
  id: string;
  zoneCode: string;
  partSeq: number;
  name: string;
  hazardType: HazardType;
  severity: number;
  source: HazardSource;
  sourceReference: string;
  effectiveFrom: Date;
  effectiveTo: Date | null;
}

export interface LaneHazard {
  laneId: string;
  zoneCode: string | null;
  zoneName: string | null;
  hazardType: HazardType | "unassessed";
  severity: number | null;
  sourceReference: string;
}

export interface RouteAssessment {
  /** Highest severity found on any lane of the route; null when nothing was found. */
  maxSeverity: number | null;
  /** Lanes that intersect an active zone, worst first. */
  hazards: LaneHazard[];
  /** Lanes with no mapped path: exposure unknown, not zero. */
  unassessedLaneIds: string[];
  /** True when a lane meets or exceeds `blockAtSeverity`. */
  blocked: boolean;
}

type Queryable = Pick<Pool | PoolClient, "query">;

export async function listActiveHazardZones(db: Queryable): Promise<HazardZone[]> {
  const { rows } = await db.query<{
    id: string;
    zone_code: string;
    part_seq: number;
    name: string;
    hazard_type: HazardType;
    severity: number;
    source: HazardSource;
    source_reference: string;
    effective_from: Date;
    effective_to: Date | null;
  }>(
    `SELECT id, zone_code, part_seq, name, hazard_type, severity, source, source_reference,
            effective_from, effective_to
       FROM active_geographic_hazard_zones
      ORDER BY severity DESC, zone_code, part_seq`,
  );
  return rows.map((row) => ({
    id: row.id,
    zoneCode: row.zone_code,
    partSeq: row.part_seq,
    name: row.name,
    hazardType: row.hazard_type,
    severity: row.severity,
    source: row.source,
    sourceReference: row.source_reference,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
  }));
}

/** Hazards on the given lanes, plus the lanes that cannot be judged at all. */
export async function assessRoute(
  db: Queryable,
  laneIds: readonly string[],
  options: { blockAtSeverity?: number } = {},
): Promise<RouteAssessment> {
  const blockAtSeverity = options.blockAtSeverity ?? DEFAULT_BLOCK_AT_SEVERITY;
  if (laneIds.length === 0) {
    return { maxSeverity: null, hazards: [], unassessedLaneIds: [], blocked: false };
  }

  const { rows } = await db.query<{
    lane_id: string;
    zone_code: string | null;
    zone_name: string | null;
    hazard_type: HazardType | "unassessed";
    severity: number | null;
    source_reference: string;
  }>(
    `SELECT lane_id, zone_code, zone_name, hazard_type, severity, source_reference
       FROM trade_lane_hazard_flags
      WHERE lane_id = ANY ($1::uuid[])
      ORDER BY severity DESC NULLS LAST, zone_code`,
    [[...laneIds]],
  );

  const hazards = rows
    .filter((row) => row.hazard_type !== "unassessed")
    .map((row) => ({
      laneId: row.lane_id,
      zoneCode: row.zone_code,
      zoneName: row.zone_name,
      hazardType: row.hazard_type,
      severity: row.severity,
      sourceReference: row.source_reference,
    }));
  const unassessedLaneIds = rows.filter((row) => row.hazard_type === "unassessed").map((row) => row.lane_id);
  const severities = hazards.map((hazard) => hazard.severity ?? 0);
  const maxSeverity = severities.length === 0 ? null : Math.max(...severities);

  return {
    maxSeverity,
    hazards,
    unassessedLaneIds,
    blocked: maxSeverity !== null && maxSeverity >= blockAtSeverity,
  };
}

export interface NodeHazard {
  nodeId: string;
  nodeName: string;
  zoneCode: string;
  zoneName: string;
  hazardType: HazardType;
  severity: number;
  sourceReference: string;
}

/**
 * Trade nodes sitting inside an active zone. This is the cheap, high-value check: it needs no lane
 * geometry and answers "should a route touch this place at all", which is most of the real question.
 */
export async function listNodeHazards(db: Queryable, nodeIds?: readonly string[]): Promise<NodeHazard[]> {
  const { rows } = await db.query<{
    node_id: string;
    node_name: string;
    zone_code: string;
    zone_name: string;
    hazard_type: HazardType;
    severity: number;
    source_reference: string;
  }>(
    `SELECT node_id, node_name, zone_code, zone_name, hazard_type, severity, source_reference
       FROM trade_node_hazard_flags
      WHERE $1::uuid[] IS NULL OR node_id = ANY ($1::uuid[])
      ORDER BY severity DESC, node_name`,
    [nodeIds === undefined ? null : [...nodeIds]],
  );
  return rows.map((row) => ({
    nodeId: row.node_id,
    nodeName: row.node_name,
    zoneCode: row.zone_code,
    zoneName: row.zone_name,
    hazardType: row.hazard_type,
    severity: row.severity,
    sourceReference: row.source_reference,
  }));
}

/** Node ids a router should exclude outright: inside a zone at or above the blocking severity. */
export async function excludedNodeIds(
  db: Queryable,
  options: { blockAtSeverity?: number } = {},
): Promise<string[]> {
  const { rows } = await db.query<{ node_id: string }>(
    `SELECT DISTINCT node_id FROM trade_node_hazard_flags WHERE severity >= $1`,
    [options.blockAtSeverity ?? DEFAULT_BLOCK_AT_SEVERITY],
  );
  return rows.map((row) => row.node_id);
}

export interface HazardZoneInput {
  zoneCode: string;
  partSeq?: number;
  name: string;
  hazardType: HazardType;
  severity: number;
  source: HazardSource;
  /** The citation a reviewer can check: circular number, bulletin id, programme name, URL. */
  sourceReference: string;
  /** Closed ring as [longitude, latitude] pairs — the axis order ST_MakePoint takes. */
  ring: ReadonlyArray<readonly [number, number]>;
  effectiveFrom?: Date;
  effectiveTo?: Date | null;
  /** The person accountable for this entry. */
  enteredBy: string;
  note?: string;
}

/**
 * Insert one polygon lobe, from a human-reviewed source. Deliberately explicit rather than part of
 * an automated feed: the upstream publications are prose, and a mis-digitised boundary silently
 * reroutes or blocks real freight. The database rejects an invalid ring.
 *
 * An area with several disjoint lobes is several calls sharing `zoneCode`, with distinct `partSeq`.
 */
export async function recordHazardZone(db: Queryable, input: HazardZoneInput): Promise<string> {
  if (!input.enteredBy.trim()) throw new Error("recordHazardZone requires enteredBy: an entry must be attributable");
  if (!input.sourceReference.trim()) throw new Error("recordHazardZone requires a sourceReference to cite");
  const ring = [...input.ring];
  if (ring.length < 4) throw new Error("a polygon ring needs at least four points (first and last identical)");
  const [firstLon, firstLat] = ring[0];
  const [lastLon, lastLat] = ring[ring.length - 1];
  if (firstLon !== lastLon || firstLat !== lastLat) throw new Error("the ring must be closed: last point must equal the first");

  const wkt = `POLYGON((${ring.map(([lon, lat]) => `${lon} ${lat}`).join(",")}))`;
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO geographic_hazard_zones
       (zone_code, part_seq, name, hazard_type, severity, source, source_reference, zone_geom,
        effective_from, effective_to, entered_by, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, ST_GeomFromText($8, 4326)::geography,
             coalesce($9::timestamptz, clock_timestamp()), $10::timestamptz, $11, $12)
     RETURNING id`,
    [
      input.zoneCode,
      input.partSeq ?? 1,
      input.name,
      input.hazardType,
      input.severity,
      input.source,
      input.sourceReference,
      wkt,
      input.effectiveFrom ?? null,
      input.effectiveTo ?? null,
      input.enteredBy,
      input.note ?? null,
    ],
  );
  return rows[0].id;
}

/** Withdraw a published area without deleting it, so the history of what was in force survives. */
// Defaults to the database clock, the same clock that stamps effective_from; the app server's clock
// can lag the database's and produce an end before the start.
export async function withdrawHazardZone(db: Queryable, zoneCode: string, at?: Date): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE geographic_hazard_zones
        SET effective_to = coalesce($2::timestamptz, clock_timestamp())
      WHERE zone_code = $1 AND (effective_to IS NULL OR effective_to > coalesce($2::timestamptz, clock_timestamp()))`,
    [zoneCode, at ?? null],
  );
  return rowCount ?? 0;
}
