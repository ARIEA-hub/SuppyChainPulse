-- =============================================================================
-- 0003_jurisdiction_boundaries.sql — authoritative jurisdiction geometry
--
-- Replaces the nullable, free-text `contractors.jurisdiction` (0002) with a value derived from
-- boundary polygons, and makes the unresolved state unrepresentable:
--
--   * every contractor's jurisdiction is DERIVED from its location by trigger — callers cannot
--     set or spoof it — and a contractor outside every loaded boundary cannot be written at all;
--   * every regulatory policy must name a jurisdiction that has a boundary (foreign key);
--   * a boundary change that would leave an existing contractor outside all coverage is rejected.
--
-- Jurisdictions NEST. A contractor in Franklin County is also in Ohio and in the United States.
-- `contractors.jurisdiction` records the MOST SPECIFIC containing boundary (for display and
-- reporting). Policy scoping must NOT compare that string to `regulatory_policies.jurisdiction`:
-- a federal policy ('US-FEDERAL') would then never equal a county code and would reach nobody.
-- The pipeline instead tests spatial containment of the contractor in the POLICY's boundary.
--
-- Deviations from the brief, both deliberate:
--   * GEOGRAPHY(MultiPolygon), not Polygon. Real administrative boundaries are routinely
--     multi-part (islands, exclaves, Alaska and Hawaii in the national boundary); a Polygon column
--     cannot store them. Any single polygon loads unchanged through ST_Multi.
--   * Seeded polygons are marked source = 'reference_fixture'. They are coarse outlines that
--     match the test fixtures; they are NOT authoritative and must be replaced with authoritative
--     data (e.g. Census TIGER/Line, national statistical offices) before production use.
-- =============================================================================

CREATE TABLE jurisdiction_boundaries (
    jurisdiction_code VARCHAR(100) PRIMARY KEY,          -- e.g. 'US-FEDERAL', 'US-OH', 'US-OH-FRANKLIN'
    name TEXT NOT NULL,
    -- 0 = nation, 1 = state/province, 2 = county/district, 3 = municipality, 4 = special district.
    -- Higher is more specific; used to pick the most specific containing boundary.
    admin_level SMALLINT NOT NULL CHECK (admin_level BETWEEN 0 AND 4),
    country_code VARCHAR(3) NOT NULL,
    boundary_geom GEOGRAPHY(MultiPolygon, 4326) NOT NULL,
    source VARCHAR(30) NOT NULL CHECK (source IN ('reference_fixture', 'authoritative')),
    source_detail TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    -- An invalid ring makes ST_Intersects answer wrongly without raising; reject it at write time.
    CONSTRAINT jurisdiction_boundaries_valid CHECK (ST_IsValid(boundary_geom::geometry))
);

CREATE INDEX idx_jurisdiction_boundaries_geom ON jurisdiction_boundaries USING GIST (boundary_geom);

COMMENT ON COLUMN jurisdiction_boundaries.boundary_geom IS
    'Load lon/lat source data through ST_Segmentize(geom, 0.1) before casting to geography: '
    'geography edges are geodesics, so a long straight lon/lat edge otherwise bows (about 0.7 km '
    'over a 2-degree east-west edge at 41N) and misclassifies points near the border.';

-- -----------------------------------------------------------------------------
-- Resolution: the most specific boundary containing a point, deterministically.
-- A point on a shared border intersects both neighbours; area then code break the tie.
-- -----------------------------------------------------------------------------
CREATE FUNCTION resolve_jurisdiction(point GEOGRAPHY) RETURNS VARCHAR
LANGUAGE sql STABLE AS $$
    SELECT jurisdiction_code
      FROM jurisdiction_boundaries
     WHERE ST_Intersects(boundary_geom, point)
     ORDER BY admin_level DESC, ST_Area(boundary_geom) ASC, jurisdiction_code ASC
     LIMIT 1
$$;

-- -----------------------------------------------------------------------------
-- Reference fixture set. Coarse outlines, densified so geodesic edges track the lon/lat outline.
-- -----------------------------------------------------------------------------
INSERT INTO jurisdiction_boundaries
    (jurisdiction_code, name, admin_level, country_code, source, source_detail, boundary_geom)
SELECT code, name, level, country, 'reference_fixture',
       'Coarse outline for development and tests; replace with authoritative boundaries.',
       ST_Multi(ST_Segmentize(ST_GeomFromText(wkt, 4326), 0.1))::geography
  FROM (VALUES
    ('US-FEDERAL', 'United States (contiguous, coarse)', 0, 'USA',
     'POLYGON((-124.7 48.4,-123.0 49.0,-95.2 49.0,-89.6 48.0,-84.8 46.5,-82.4 45.3,-82.5 42.0,'
     '-79.0 43.3,-76.0 44.0,-74.7 45.0,-71.5 45.0,-69.2 47.4,-67.8 47.1,-67.0 44.8,-70.0 43.5,'
     '-70.6 41.5,-74.0 40.5,-75.5 38.5,-76.0 36.9,-75.5 35.2,-78.0 33.8,-81.0 31.5,-80.0 26.5,'
     '-80.4 25.1,-81.8 25.8,-82.8 28.0,-84.3 30.0,-87.0 30.3,-89.6 30.0,-90.0 29.1,-93.8 29.7,'
     '-97.2 27.8,-97.4 25.9,-99.5 27.5,-101.4 29.8,-103.0 29.0,-104.7 29.9,-106.5 31.8,'
     '-108.2 31.3,-111.1 31.3,-114.8 32.5,-117.1 32.5,-118.5 34.0,-120.6 34.6,-122.4 37.8,'
     '-124.2 40.4,-124.1 42.0,-124.0 46.3,-124.7 48.4))'),
    ('US-OH', 'Ohio (coarse)', 1, 'USA',
     'POLYGON((-84.82 39.10,-84.82 41.70,-83.45 41.73,-82.70 41.45,-81.30 41.75,-80.52 41.98,'
     '-80.52 40.64,-80.87 39.70,-81.70 39.20,-82.60 38.40,-83.70 38.63,-84.82 39.10))'),
    ('US-OH-FRANKLIN', 'Franklin County, Ohio (coarse)', 2, 'USA',
     'POLYGON((-83.25 39.81,-82.77 39.81,-82.77 40.16,-83.25 40.16,-83.25 39.81))'),
    ('AU-NSW', 'New South Wales (coarse)', 1, 'AUS',
     'POLYGON((141.0 -37.5,153.7 -37.5,153.7 -28.2,141.0 -28.2,141.0 -37.5))')
  ) AS fixture(code, name, level, country, wkt);

-- -----------------------------------------------------------------------------
-- Backfill. Existing values came from 0002's unvalidated free text, so every row is re-derived.
-- -----------------------------------------------------------------------------
UPDATE contractors SET jurisdiction = resolve_jurisdiction(location_point);

DO $$
DECLARE
    unresolved INTEGER;
BEGIN
    SELECT count(*) INTO unresolved FROM contractors WHERE jurisdiction IS NULL;
    IF unresolved > 0 THEN
        RAISE EXCEPTION
            '% contractor(s) lie outside every jurisdiction boundary, so jurisdiction cannot be made NOT NULL. '
            'Load authoritative boundaries covering them, or deactivate and remove them, then re-run.',
            unresolved;
    END IF;
END;
$$;

ALTER TABLE contractors
    ALTER COLUMN jurisdiction SET NOT NULL;

COMMENT ON COLUMN contractors.jurisdiction IS
    'Most specific jurisdiction_boundaries row containing location_point. Derived by trigger; '
    'any value supplied by a writer is overwritten. Do not use for policy scoping (see 0003 header).';

-- -----------------------------------------------------------------------------
-- Derive on every write. Supplied values are ignored: the geometry is the authority.
-- -----------------------------------------------------------------------------
CREATE FUNCTION derive_contractor_jurisdiction() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.jurisdiction := resolve_jurisdiction(NEW.location_point);
    IF NEW.jurisdiction IS NULL THEN
        RAISE EXCEPTION
            'jurisdiction unresolved: contractor "%" at % lies outside every loaded jurisdiction boundary',
            NEW.company_name, ST_AsText(NEW.location_point)
            USING ERRCODE = '23502',
                  HINT = 'Load an authoritative boundary covering this location before onboarding the contractor.';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_contractors_jurisdiction
    BEFORE INSERT OR UPDATE OF location_point, jurisdiction ON contractors
    FOR EACH ROW EXECUTE FUNCTION derive_contractor_jurisdiction();

-- -----------------------------------------------------------------------------
-- Keep contractors consistent when boundaries change. A new, more specific boundary reassigns the
-- contractors inside it; removing coverage that leaves a contractor nowhere fails via the trigger
-- above, rolling the boundary change back. Re-resolves every contractor, which is fine while
-- boundary edits are rare bulk loads; switch to a bounding-box-filtered refresh at large scale.
-- -----------------------------------------------------------------------------
CREATE FUNCTION refresh_contractor_jurisdictions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE contractors
       SET jurisdiction = resolve_jurisdiction(location_point)
     WHERE jurisdiction IS DISTINCT FROM resolve_jurisdiction(location_point);
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_jurisdiction_boundaries_refresh
    AFTER INSERT OR UPDATE OR DELETE ON jurisdiction_boundaries
    FOR EACH STATEMENT EXECUTE FUNCTION refresh_contractor_jurisdictions();

CREATE TRIGGER trg_jurisdiction_boundaries_refresh_truncate
    AFTER TRUNCATE ON jurisdiction_boundaries
    FOR EACH STATEMENT EXECUTE FUNCTION refresh_contractor_jurisdictions();

-- -----------------------------------------------------------------------------
-- A policy must be scoped to a jurisdiction that has geometry. Deleting a boundary still referenced
-- by a policy is refused rather than silently unscoping the policy.
-- -----------------------------------------------------------------------------
ALTER TABLE regulatory_policies
    ADD CONSTRAINT regulatory_policies_jurisdiction_fkey
        FOREIGN KEY (jurisdiction) REFERENCES jurisdiction_boundaries(jurisdiction_code)
        ON UPDATE CASCADE ON DELETE RESTRICT;
