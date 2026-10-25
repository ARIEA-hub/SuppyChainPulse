-- =============================================================================
-- 0024_india_and_eu_jurisdictions.sql — somewhere to put Indian and EU rules
--
-- Two sources were registered in 0023 and immediately switched off, for the same reason: a rule
-- has to be scoped to a jurisdiction with geometry, and neither India nor the EU had one. Every
-- counterparty in the register is Indian and none of them sat inside any boundary, so the
-- regulatory path and the sourcing path addressed disjoint populations — the system could tell you
-- which Ohio contractors a US rule touched, and nothing at all about the suppliers it was built to
-- find.
--
-- Coarse outlines here, as 0003 did, because a migration cannot depend on a download. They are
-- bounding boxes and they are marked `reference_fixture` to say so. `npm run boundaries:load`
-- replaces both with Eurostat GISCO 2024 geometry — India at 2,974,193 km² and the EU at
-- 4,225,207 km² against these boxes' crude approximations — and the loader refuses to leave a
-- contractor outside every boundary, so a bad replacement fails loudly rather than quietly.
--
-- With the boundaries in place EUR-Lex can be pointed at the EU and switched on. It stays without
-- auto-promotion: the CFR trade map keys off US citations, and a CELEX number tells it nothing, so
-- every EU rule queues for a person until an EU-side map exists.
-- =============================================================================

INSERT INTO jurisdiction_boundaries
    (jurisdiction_code, name, admin_level, country_code, source, source_detail, boundary_geom)
VALUES
(
    'IN',
    'India',
    0,
    'IND',
    'reference_fixture',
    'Coarse bounding box for development and tests; replaced by Eurostat GISCO 2024 via '
    'npm run boundaries:load. NOTE: GISCO depicts disputed boundaries from an EU statistical '
    'standpoint, which is not necessarily the depiction required of maps published in India. It is '
    'used to decide which jurisdiction a point falls in, not to draw a map — if this system ever '
    'displays an Indian map, Survey of India data should replace it.',
    ST_Multi(ST_Segmentize(
        ST_GeomFromText('POLYGON((68.1 6.5, 97.4 6.5, 97.4 35.7, 68.1 35.7, 68.1 6.5))', 4326), 0.1
    ))::geography
),
(
    'EU',
    'European Union',
    0,
    -- ISO assigns the union no alpha-3; 'EUU' is the World Bank's and is what this column holds.
    'EUU',
    'reference_fixture',
    'Coarse bounding box for development and tests; replaced by the union of the 27 member states '
    'from Eurostat GISCO 2024 via npm run boundaries:load.',
    ST_Multi(ST_Segmentize(
        ST_GeomFromText('POLYGON((-10.5 34.8, 34.6 34.8, 34.6 71.2, -10.5 71.2, -10.5 34.8))', 4326), 0.1
    ))::geography
)
-- A deployment that has already run `boundaries:load` holds the authoritative geometry for these
-- codes. Replacing it with a bounding box here would be a silent downgrade, so the fixture is only
-- a floor for a database that has none.
ON CONFLICT (jurisdiction_code) DO NOTHING;

-- EUR-Lex now has somewhere to put a rule, so it can be switched on.
UPDATE regulatory_sources
   SET default_jurisdiction = 'EU',
       enabled = TRUE,
       licence_note =
           'Open SPARQL endpoint, no registration and no key — the registration requirement people '
           'cite applies to the separate SOAP web service, which is not used. Reuse of Commission '
           'documents is permitted under Decision 2011/833/EU with the source acknowledged. Be '
           'polite: few concurrent queries, and the endpoint times out at around a minute. Entry '
           'into force is frequently staged, so an act can carry several dates and a candidate with '
           'more than one never auto-promotes.'
 WHERE code = 'EU_EURLEX';

-- The Indian sources have a jurisdiction now too. They stay disabled because neither publishes
-- anything to poll — that was never about the boundary.
UPDATE regulatory_sources SET default_jurisdiction = 'IN' WHERE code IN ('IN_EGAZETTE', 'IN_DPIIT_QCO');
