-- =============================================================================
-- 0012_high_band_verification.sql — hold high-scoring matches that the embedding cannot be trusted on
--
-- The 13 Oct calibration run measured what the threshold alone can never fix. Against real
-- text-embedding-3-small vectors, the three worst false positives scored ABOVE the 0.82 high
-- threshold and would have been dispatched automatically:
--
--     tn-autobody          0.9422   "on-site welding of structural connections"
--                                   vs "automotive body shop welding and panel repair"
--     tn-residential-hvac  0.9401   "data hall HVAC" vs "residential heat-pump installs"
--     tn-residential-roof  0.9352   "re-roof a 200,000 sq ft warehouse"
--                                   vs "residential shingle roofing and gutter repair"
--
-- The highest-scoring negative in the whole set (0.9422) outranks most true positives, and the
-- lowest true positive scored 0.4484, so the classes overlap across nearly the entire range. Raising
-- the threshold deletes real matches long before it reaches these three. The failure is not the
-- cutoff: cosine similarity does not separate residential or consumer work from industrial work
-- within the same trade, because the trade words are identical and only the SETTING differs.
--
-- So setting is what this migration tests. A contractor whose own stated capability carries a
-- residential or consumer marker is held for verification however high it scores, rather than
-- dispatched. Three properties:
--
--   1. IT HOLDS, IT DOES NOT DROP. A held match stays `detected` with `held_for_verification` set.
--      A `qualified` verdict releases it to the normal outreach path on the next matcher run; a
--      `not_qualified` verdict leaves it where it is. The verifier decides eligibility, the matcher
--      still decides dispatch, and nothing here bypasses screening, consent or the footer rules.
--   2. IT COSTS NOTHING TO BE WRONG ABOUT. Holding happens BEFORE copy generation, so a false
--      positive no longer spends an outreach-model call. Verification runs on Haiku through the
--      Batch API at roughly $0.0001 a match — far below the cost of the copy it replaces.
--   3. THE MARKERS ARE DATA, NOT CODE. Operations can add one without a deploy, and every held match
--      records which marker held it, so a hold is explainable months later.
--
-- Deliberately NOT done: inferring the setting with a model at match time (that is the verification
-- pass itself, and doing it twice pays twice), and widening `match_tier`, which 0001 persists so a
-- later threshold change cannot re-label history.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The markers.
-- -----------------------------------------------------------------------------
CREATE TABLE verification_risk_markers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    /** Lower-case phrase looked for in the contractor's stated capability. */
    marker TEXT NOT NULL UNIQUE CHECK (marker = lower(btrim(marker)) AND length(marker) >= 3),
    /** What kind of mismatch this marker suggests. */
    setting VARCHAR(16) NOT NULL CHECK (setting IN ('residential', 'consumer', 'automotive', 'other')),
    /** Why it is here: ideally the calibration pair that exposed it. */
    reason TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    added_by TEXT NOT NULL DEFAULT 'migration 0012',
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_verification_markers_active ON verification_risk_markers (marker) WHERE is_active;

COMMENT ON TABLE verification_risk_markers IS
    'Phrases in a contractor capability that mark consumer or residential work. A high-scoring match '
    'to such a contractor is held for verification rather than dispatched. Seeded from the 13 Oct 2026 '
    'calibration failures; extend it as new ones are found.';

INSERT INTO verification_risk_markers (marker, setting, reason) VALUES
    ('residential',            'residential', 'tn-residential-hvac 0.9401, tn-residential-roof 0.9352, tn-just-below, tn-multi-residential: the single most common false positive'),
    ('homeowner',              'residential', 'Same setting mismatch stated a different way.'),
    ('home owner',             'residential', 'Spacing variant of homeowner.'),
    ('shingle',                'residential', 'tn-residential-roof: shingles are residential; commercial roofing is TPO or modified bitumen.'),
    ('gutter',                 'residential', 'tn-residential-roof.'),
    ('driveway',               'residential', 'tn-driveway, tn-multi-residential: residential flatwork against industrial site work.'),
    ('patio',                  'residential', 'tn-multi-residential.'),
    ('swimming pool',          'residential', 'tn-poolconcrete: pool shells are concrete, and nothing like a control-house slab.'),
    ('fireplace',              'residential', 'tn-fireplace: masonry repair against structural CMU work.'),
    ('chimney',                'residential', 'tn-fireplace.'),
    ('auto body',              'automotive',  'tn-autobody 0.9422, the highest-scoring negative in the set: panel welding against structural welding.'),
    ('autobody',               'automotive',  'Spelling variant of auto body.'),
    ('automotive',             'automotive',  'tn-autobody.'),
    ('panel repair',           'automotive',  'tn-autobody.'),
    ('junk removal',           'consumer',    'tn-junkremoval: hauling against brownfield remediation.'),
    ('dumpster rental',        'consumer',    'tn-junkremoval.'),
    ('decorative paint',       'consumer',    'tn-decorative-paint: decorative work against industrial protective coatings.'),
    ('wallpaper',              'consumer',    'tn-decorative-paint.'),
    ('landscape irrigation',   'consumer',    'tn-hardscape: irrigation against water main and storm drain work.'),
    ('hardscap',               'consumer',    'tn-hardscape; stem matches hardscape and hardscaping.'),
    ('kitchen exhaust',        'consumer',    'tn-kitchen-exhaust: kitchen hoods against cleanroom environmental controls.'),
    ('potable water',          'consumer',    'tn-potable: same NAICS 238220 as liquid cooling, entirely different work.'),
    ('desktop 3d printing',    'consumer',    'tn-3dprint: prototyping plastic against CNC machining of titanium.'),
    ('light-tower rental',     'consumer',    'tn-generator-rental: equipment hire against transformer installation.'),
    ('portable generator',     'consumer',    'tn-generator-rental.');

-- -----------------------------------------------------------------------------
-- 2. The test. Returns the first active marker found, or NULL when nothing matches.
-- -----------------------------------------------------------------------------
CREATE FUNCTION capability_risk_marker(capability TEXT)
RETURNS TEXT LANGUAGE sql STABLE AS $$
    SELECT m.marker
      FROM verification_risk_markers m
     WHERE m.is_active
       AND capability IS NOT NULL
       AND position(m.marker IN lower(capability)) > 0
     -- Longest first: "landscape irrigation" is more specific than a short stem, and the recorded
     -- reason should be the most informative one.
     ORDER BY length(m.marker) DESC, m.marker
     LIMIT 1
$$;

COMMENT ON FUNCTION capability_risk_marker(TEXT) IS
    'The residential/consumer marker in a contractor capability, or NULL. A high-scoring match to a '
    'contractor with a marker is held for verification instead of dispatched (see matcher.ts).';

-- -----------------------------------------------------------------------------
-- 3. Held matches record why.
-- -----------------------------------------------------------------------------
ALTER TABLE matched_opportunities
    ADD COLUMN held_for_verification BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN verification_risk_marker TEXT;

ALTER TABLE matched_opportunities
    ADD CONSTRAINT held_match_names_its_marker
        CHECK (NOT held_for_verification OR verification_risk_marker IS NOT NULL);

-- A held match must never be out for delivery: that is the whole point of holding it.
ALTER TABLE matched_opportunities
    ADD CONSTRAINT held_match_not_dispatched
        CHECK (NOT held_for_verification OR match_status NOT IN ('outreach_queued', 'outreach_sent'));

CREATE INDEX idx_matches_held ON matched_opportunities (held_for_verification)
    WHERE held_for_verification;

COMMENT ON COLUMN matched_opportunities.held_for_verification IS
    'Scored at or above the high threshold but held: the contractor states residential or consumer '
    'work, which the embedding does not separate from industrial. Released by a qualified verdict.';

-- -----------------------------------------------------------------------------
-- 4. The verification pass now claims both populations.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pending_secondary_verifications(verifier_model TEXT, batch_limit INT DEFAULT 200)
RETURNS TABLE (
    match_id UUID,
    signal_id UUID,
    contractor_id UUID,
    cosine_score NUMERIC,
    signal_title TEXT,
    signal_trades TEXT[],
    contractor_name TEXT,
    contractor_primary_trade TEXT,
    contractor_secondary_trades TEXT[],
    contractor_capabilities TEXT
) LANGUAGE sql STABLE AS $$
    SELECT m.id, m.signal_id, m.contractor_id, m.vector_cosine_score,
           s.title, s.required_trades,
           c.company_name, c.primary_trade, coalesce(c.secondary_trades, '{}'), c.capabilities_summary
      FROM matched_opportunities m
      JOIN macro_signals s ON s.id = m.signal_id
      JOIN contractors c ON c.id = m.contractor_id
     WHERE m.match_status = 'detected'
       -- The original band, plus high scorers held back on a setting marker (0012).
       AND (m.match_tier = 'secondary_niche' OR m.held_for_verification)
       AND NOT EXISTS (
           SELECT 1 FROM match_verifications v
            WHERE v.match_id = m.id AND v.model = verifier_model
       )
     -- Held high scorers first: they are the ones that would otherwise have been contacted.
     ORDER BY m.held_for_verification DESC, m.vector_cosine_score DESC, m.id
     LIMIT batch_limit
$$;

/** Everything waiting on a verdict, for an operator view. */
CREATE VIEW matches_awaiting_verification AS
SELECT m.id AS match_id,
       m.signal_id,
       m.contractor_id,
       c.company_name,
       m.vector_cosine_score,
       m.match_tier,
       m.held_for_verification,
       m.verification_risk_marker,
       v.verdict AS latest_verdict,
       v.model AS latest_model
  FROM matched_opportunities m
  JOIN contractors c ON c.id = m.contractor_id
  LEFT JOIN match_latest_verification v ON v.match_id = m.id
 WHERE m.match_status = 'detected'
   AND (m.match_tier = 'secondary_niche' OR m.held_for_verification)
 ORDER BY m.held_for_verification DESC, m.vector_cosine_score DESC;
