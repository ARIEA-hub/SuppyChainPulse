-- =============================================================================
-- 0009_trade_lane_geometry_and_hazards.sql — hazard zones, and the lane geometry needed to test them
--
-- Until now a trade lane was purely topological: two node ids and a cost. That is enough to price a
-- route and wrong for asking "does this route pass through somewhere it must not", which needs the
-- path itself. So lanes gain an optional `path_geom`, and hazard zones get their own table.
--
-- Three decisions worth knowing:
--
--   1. HAZARD ZONES ARE SEPARATE FROM jurisdiction_boundaries, and must stay so. That table drives
--      `resolve_jurisdiction`, which returns the most specific boundary containing a contractor
--      (ORDER BY admin_level DESC): a hazard polygon in it would be returned as a contractor's
--      jurisdiction. Its statement-level refresh trigger also re-derives every contractor's
--      jurisdiction on every write, and its orphan check rolls back any load that leaves a
--      contractor uncovered — neither is wanted on a feed that changes often.
--   2. GEOGRAPHY, AND `NOT ST_Intersects` RATHER THAN `ST_Disjoint`. PostGIS documents ST_Disjoint
--      for `geometry` only and states it uses no index; the negated ST_Intersects is both
--      geography-capable and index-assisted. Every spatial column here is geography, as elsewhere.
--   3. A LANE WITH NO PATH IS "UNASSESSED", NEVER "CLEAR". Routes are priced from lanes that may
--      predate this column, and treating missing geometry as safe is the silent-failure pattern this
--      codebase has already been bitten by twice. `trade_lane_hazard_flags` reports those lanes with
--      hazard_type = 'unassessed' so the gap is visible rather than reassuring.
--
-- Multi-part areas: the column is GEOGRAPHY(POLYGON) per spec, so an area with several disjoint
-- lobes — which the Joint War Committee's listed areas routinely are — is stored as several rows
-- sharing a `zone_code`, one per lobe, distinguished by `part_seq`. Queries group by zone_code.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Lane geometry and product scope.
-- -----------------------------------------------------------------------------
ALTER TABLE trade_lanes
    ADD COLUMN path_geom GEOGRAPHY(LINESTRING, 4326),
    ADD COLUMN hs_product_chapters SMALLINT[] NOT NULL DEFAULT '{}';

-- HS chapters are 01-99. Storing the chapter rather than the full heading keeps this coarse on
-- purpose: it scopes a lane to a kind of goods, and is not a substitute for a tariff schedule.
-- A CHECK cannot contain a subquery, so the range test lives in an IMMUTABLE helper.
CREATE FUNCTION hs_chapters_valid(chapters SMALLINT[]) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT coalesce(bool_and(chapter BETWEEN 1 AND 99), true) FROM unnest(chapters) AS chapter
$$;

ALTER TABLE trade_lanes
    ADD CONSTRAINT trade_lanes_hs_chapters_valid CHECK (hs_chapters_valid(hs_product_chapters));

CREATE INDEX idx_trade_lanes_path ON trade_lanes USING GIST (path_geom);
CREATE INDEX idx_trade_lanes_hs_chapters ON trade_lanes USING GIN (hs_product_chapters);

COMMENT ON COLUMN trade_lanes.path_geom IS
    'The physical path the lane follows, for hazard intersection. NULL means not yet mapped, which '
    'trade_lane_hazard_flags reports as unassessed rather than clear.';

COMMENT ON COLUMN trade_lanes.hs_product_chapters IS
    'HS chapters (1-99) this lane carries. Used to scope product-specific restrictions; not a tariff source.';

-- -----------------------------------------------------------------------------
-- 2. Hazard zones.
-- -----------------------------------------------------------------------------
CREATE TABLE geographic_hazard_zones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    /** Groups the lobes of one published area, e.g. 'JWC-2026-BLACK-SEA'. */
    zone_code VARCHAR(60) NOT NULL,
    part_seq SMALLINT NOT NULL DEFAULT 1 CHECK (part_seq >= 1),
    name TEXT NOT NULL,
    hazard_type VARCHAR(24) NOT NULL
        CHECK (hazard_type IN ('conflict', 'sanctions_restriction', 'navwarn', 'piracy', 'port_closure', 'other')),
    /** 1 advisory .. 5 do not enter. Routing treats >= `block_at_severity` as impassable. */
    severity SMALLINT NOT NULL CHECK (severity BETWEEN 1 AND 5),
    source VARCHAR(24) NOT NULL
        CHECK (source IN ('jwc_circular', 'navarea_warning', 'ofac_program', 'operator_manual', 'other')),
    /** The citation a human can check: circular number, NAVAREA bulletin id, programme name, URL. */
    source_reference TEXT NOT NULL CHECK (length(btrim(source_reference)) > 0),
    zone_geom GEOGRAPHY(POLYGON, 4326) NOT NULL,
    effective_from TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    /** NULL = still in force. Published areas are withdrawn, not deleted, so history stays. */
    effective_to TIMESTAMP WITH TIME ZONE,
    entered_by TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    note TEXT,
    UNIQUE (zone_code, part_seq),
    CONSTRAINT hazard_zone_window CHECK (effective_to IS NULL OR effective_to > effective_from),
    -- An invalid ring makes ST_Intersects answer wrongly without raising; reject it at write time,
    -- exactly as jurisdiction_boundaries does.
    CONSTRAINT hazard_zone_valid CHECK (ST_IsValid(zone_geom::geometry))
);

CREATE INDEX idx_hazard_zones_geom ON geographic_hazard_zones USING GIST (zone_geom);
CREATE INDEX idx_hazard_zones_active ON geographic_hazard_zones (hazard_type, severity)
    WHERE effective_to IS NULL;

COMMENT ON TABLE geographic_hazard_zones IS
    'Active geopolitical restriction and navigational-warning areas. One row per polygon lobe; lobes of '
    'the same published area share zone_code. Loaded by a human from a cited source — see the manual protocol.';

CREATE VIEW active_geographic_hazard_zones AS
SELECT *
  FROM geographic_hazard_zones
 WHERE effective_from <= clock_timestamp()
   AND (effective_to IS NULL OR effective_to > clock_timestamp());

-- -----------------------------------------------------------------------------
-- 3. Flags. Lanes and nodes that touch an active zone, plus lanes that cannot be judged at all.
-- -----------------------------------------------------------------------------
CREATE VIEW trade_lane_hazard_flags AS
SELECT l.id AS lane_id,
       l.origin_node_id,
       l.destination_node_id,
       z.zone_code,
       z.name AS zone_name,
       z.hazard_type,
       z.severity,
       z.source_reference
  FROM trade_lanes l
  JOIN active_geographic_hazard_zones z ON ST_Intersects(z.zone_geom, l.path_geom)
 WHERE l.path_geom IS NOT NULL
UNION ALL
-- A lane with no mapped path is reported, not assumed safe.
SELECT l.id, l.origin_node_id, l.destination_node_id,
       NULL::VARCHAR(60), NULL::TEXT, 'unassessed'::VARCHAR(24), NULL::SMALLINT,
       'trade_lanes.path_geom is NULL: hazard exposure unknown'
  FROM trade_lanes l
 WHERE l.path_geom IS NULL;

CREATE VIEW trade_node_hazard_flags AS
SELECT n.id AS node_id,
       n.node_name,
       z.zone_code,
       z.name AS zone_name,
       z.hazard_type,
       z.severity,
       z.source_reference
  FROM trade_nodes n
  JOIN active_geographic_hazard_zones z ON ST_Intersects(z.zone_geom, n.location_point)
 WHERE n.location_point IS NOT NULL;

/**
 * Worst hazard per lane for a candidate route, with `unassessed` lanes surfaced separately so a
 * caller can refuse to price a route it cannot judge.
 */
CREATE FUNCTION route_hazard_summary(lane_ids UUID[])
RETURNS TABLE (
    lane_id UUID,
    max_severity SMALLINT,
    hazard_types TEXT[],
    zone_codes TEXT[],
    unassessed BOOLEAN
) LANGUAGE sql STABLE AS $$
    SELECT f.lane_id,
           max(f.severity)::smallint AS max_severity,
           array_remove(array_agg(DISTINCT f.hazard_type::text ORDER BY f.hazard_type::text), 'unassessed') AS hazard_types,
           array_remove(array_agg(DISTINCT f.zone_code::text), NULL) AS zone_codes,
           bool_or(f.hazard_type = 'unassessed') AS unassessed
      FROM trade_lane_hazard_flags f
     WHERE f.lane_id = ANY (lane_ids)
     GROUP BY f.lane_id
$$;
