-- =============================================================================
-- 0001_init_schema.sql — SupplyChainPulse foundation schema (spec §6)
--
-- Requirements:
--   * PostgreSQL >= 13   (built-in gen_random_uuid())
--   * PostGIS  >= 3.0    (GEOGRAPHY(POINT, 4326), GiST on geography)
--   * pgvector >= 0.5.0  (HNSW indexes; vector(1536) is within the 2000-dim HNSW limit)
--
-- Conventions:
--   * All coordinates are WGS84 (EPSG:4326) GEOGRAPHY. Build points as
--     ST_SetSRID(ST_MakePoint(<longitude>, <latitude>), 4326)::geography — X is LONGITUDE.
--   * ST_DWithin / ST_Distance on GEOGRAPHY operate in METERS on the spheroid.
--   * Sections marked "-- [added]" go beyond the literal spec §6 DDL; each one is
--     explained inline and none of them removes or renames a spec column.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS vector;

-- -----------------------------------------------------------------------------
-- 1. Macro Project Signals
-- -----------------------------------------------------------------------------
CREATE TABLE macro_signals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_id VARCHAR(100) UNIQUE,
    pillar VARCHAR(50) NOT NULL
        CHECK (pillar IN ('ai_chips', 'space', 'crypto', 'rare_earths', 'manufacturing')),
    title TEXT NOT NULL,
    description TEXT,
    allocated_budget NUMERIC(15, 2) NOT NULL
        CHECK (allocated_budget >= 0),                                   -- [added]
    currency VARCHAR(3) DEFAULT 'USD',
    project_visibility_state BOOLEAN NOT NULL DEFAULT true,              -- Privacy Gate Toggle
    required_trades TEXT[] NOT NULL
        CHECK (cardinality(required_trades) > 0),                        -- [added] empty array can never match
    embedding vector(1536),                                              -- Vector representation of RFP text
    location_point GEOGRAPHY(POINT, 4326) NOT NULL,
    source_url TEXT,
    raw_payload JSONB,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_macro_signals_geo ON macro_signals USING GIST (location_point);
CREATE INDEX idx_macro_signals_pillar ON macro_signals(pillar);
CREATE INDEX idx_macro_signals_visibility ON macro_signals(project_visibility_state);
CREATE INDEX idx_macro_signals_required_trades ON macro_signals USING GIN (required_trades);  -- [added]
CREATE INDEX idx_macro_signals_embedding ON macro_signals
    USING hnsw (embedding vector_cosine_ops);                                                  -- [added]

-- -----------------------------------------------------------------------------
-- 2. Regional Trade Sub-Contractors
-- -----------------------------------------------------------------------------
CREATE TABLE contractors (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_name VARCHAR(255) NOT NULL,
    primary_trade VARCHAR(100) NOT NULL,
    secondary_trades TEXT[],
    certifications TEXT[],                                               -- e.g. ARRAY['ISO9001', 'AS9100', 'OSHA30', 'HAZMAT']
    capabilities_summary TEXT,
    embedding vector(1536),
    location_point GEOGRAPHY(POINT, 4326) NOT NULL,
    contact_name VARCHAR(150),
    contact_email VARCHAR(255) NOT NULL,
    contact_phone VARCHAR(50),
    digital_visibility_score INT CHECK (digital_visibility_score BETWEEN 0 AND 100),
    is_active BOOLEAN NOT NULL DEFAULT true,                             -- [added] NOT NULL: NULL would silently exclude a contractor
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_contractors_geo ON contractors USING GIST (location_point);
CREATE INDEX idx_contractors_trades ON contractors USING GIN (secondary_trades);
CREATE INDEX idx_contractors_primary_trade ON contractors(primary_trade) WHERE is_active;      -- [added] matcher filters on primary_trade
CREATE INDEX idx_contractors_embedding ON contractors
    USING hnsw (embedding vector_cosine_ops);                                                  -- [added]

-- -----------------------------------------------------------------------------
-- 3. Policy & Regulatory Frameworks
-- -----------------------------------------------------------------------------
CREATE TABLE regulatory_policies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    policy_code VARCHAR(100) UNIQUE NOT NULL,                            -- e.g. 'EPA_SEC_111', 'BABA_STEEL_2026'
    title TEXT NOT NULL,
    jurisdiction VARCHAR(100) NOT NULL,
    impact_summary TEXT,
    affected_trades TEXT[] NOT NULL,
    embedding vector(1536),
    enforcement_date DATE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_regulatory_policies_trades ON regulatory_policies USING GIN (affected_trades);   -- [added]
CREATE INDEX idx_regulatory_policies_embedding ON regulatory_policies
    USING hnsw (embedding vector_cosine_ops);                                                     -- [added]

-- -----------------------------------------------------------------------------
-- 4. Trade Network Nodes & Indirect Arbitrage Lanes
-- -----------------------------------------------------------------------------
CREATE TABLE trade_nodes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    node_name VARCHAR(150) NOT NULL,
    country_code VARCHAR(3) NOT NULL,
    facility_type VARCHAR(50)
        CHECK (facility_type IN ('origin_supplier', 'ftz_hub', 'processing_plant', 'destination')),
    location_point GEOGRAPHY(POINT, 4326),
    compliance_attributes TEXT[],                                        -- e.g. ARRAY['USMCA_Eligible', 'BABA_Compliant']
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_trade_nodes_geo ON trade_nodes USING GIST (location_point);                      -- [added]
CREATE INDEX idx_trade_nodes_country ON trade_nodes(country_code);                                -- [added]
CREATE INDEX idx_trade_nodes_compliance ON trade_nodes USING GIN (compliance_attributes);         -- [added]

CREATE TABLE trade_lanes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    origin_node_id UUID NOT NULL REFERENCES trade_nodes(id) ON DELETE CASCADE,          -- [added] NOT NULL: a lane needs both ends
    destination_node_id UUID NOT NULL REFERENCES trade_nodes(id) ON DELETE CASCADE,     -- [added] NOT NULL
    freight_cost_per_unit NUMERIC(10, 2) NOT NULL CHECK (freight_cost_per_unit >= 0),   -- [added] CHECK
    transit_days INT NOT NULL CHECK (transit_days >= 0),                                -- [added] CHECK
    tariff_rate NUMERIC(5, 4) NOT NULL DEFAULT 0.0000 CHECK (tariff_rate >= 0),         -- e.g. 0.2500 = 25%
    processing_cost_per_unit NUMERIC(10, 2) DEFAULT 0.00 CHECK (processing_cost_per_unit >= 0),
    hs_code_transformation BOOLEAN NOT NULL DEFAULT false,                              -- [added] NOT NULL
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT trade_lanes_no_self_loop CHECK (origin_node_id <> destination_node_id)   -- [added]
);

-- [added] Graph loads read every lane by endpoint; FK columns are not auto-indexed in Postgres.
-- Deliberately NOT unique on (origin, destination): parallel lanes (sea vs. air) are legitimate.
CREATE INDEX idx_trade_lanes_origin ON trade_lanes(origin_node_id);
CREATE INDEX idx_trade_lanes_destination ON trade_lanes(destination_node_id);

-- -----------------------------------------------------------------------------
-- 5. Opportunity Matches & Outreach Log
-- -----------------------------------------------------------------------------
CREATE TABLE matched_opportunities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    signal_id UUID NOT NULL REFERENCES macro_signals(id) ON DELETE CASCADE,       -- [added] NOT NULL
    contractor_id UUID NOT NULL REFERENCES contractors(id) ON DELETE CASCADE,     -- [added] NOT NULL
    policy_id UUID REFERENCES regulatory_policies(id),
    spatial_distance_miles NUMERIC(8, 2) NOT NULL,
    vector_cosine_score NUMERIC(5, 4) NOT NULL
        CHECK (vector_cosine_score BETWEEN -1 AND 1),                             -- [added]
    -- [added] Spec §3.1 defines two actionable similarity bands with different downstream handling:
    --   high_priority   (score >= 0.82)          -> direct dispatch, copy generated immediately
    --   secondary_niche (0.65 <= score < 0.82)   -> parked as 'detected' until LLM verification
    -- Persisted so a later threshold change never silently re-labels historical rows.
    match_tier VARCHAR(20) NOT NULL
        CHECK (match_tier IN ('high_priority', 'secondary_niche')),
    match_status VARCHAR(50) DEFAULT 'detected'
        CHECK (match_status IN ('detected', 'outreach_queued', 'outreach_sent', 'replied', 'bid_submitted', 'declined')),
    generated_copy TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    -- [added] Idempotency: pipeline retries / re-runs must never create duplicate outreach rows.
    CONSTRAINT matched_opportunities_signal_contractor_key UNIQUE (signal_id, contractor_id)
);

CREATE INDEX idx_matches_status ON matched_opportunities(match_status);
CREATE INDEX idx_matches_contractor ON matched_opportunities(contractor_id);                     -- [added] FK
CREATE INDEX idx_matches_policy ON matched_opportunities(policy_id) WHERE policy_id IS NOT NULL; -- [added] FK

-- -----------------------------------------------------------------------------
-- [added] Privacy Gate — database-level backstop (spec §4 Phase 2, §10 test 2)
--
-- The pipeline checks project_visibility_state in application code, but a bug, a
-- manual script, or a future worker must never be able to queue or send outreach
-- for a confidential signal. This trigger makes that invariant unbreakable:
-- any row entering 'outreach_queued' / 'outreach_sent' for a signal whose
-- project_visibility_state is false is rejected with SQLSTATE 23514.
-- -----------------------------------------------------------------------------
CREATE FUNCTION enforce_privacy_gate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.match_status IN ('outreach_queued', 'outreach_sent')
       AND EXISTS (
            SELECT 1 FROM macro_signals s
            WHERE s.id = NEW.signal_id AND s.project_visibility_state = false
       )
    THEN
        RAISE EXCEPTION 'privacy gate: signal % has project_visibility_state = false; outbound outreach is not permitted', NEW.signal_id
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_matched_opportunities_privacy_gate
    BEFORE INSERT OR UPDATE OF match_status ON matched_opportunities
    FOR EACH ROW EXECUTE FUNCTION enforce_privacy_gate();
