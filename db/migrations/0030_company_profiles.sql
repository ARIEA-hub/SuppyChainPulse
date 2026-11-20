-- =============================================================================
-- 0030_company_profiles.sql — what a company says about itself (collection only)
--
-- Tier 1 of docs/decisions/0001: ask the company about itself in CATEGORIES, never about individual
-- rules. The company supplies it, with a stated purpose, so nothing is inferred behind its back. No
-- model reads this yet.
--
-- Shape choices:
--   - Append-only VERSIONS under a stable company_id. A company's description changes, and what the
--     system believed at the time of a past decision is part of that decision's evidence, so an edit
--     is a new version and the old one stays. UPDATE is refused.
--   - DELETE is allowed, deliberately: this is business data about named parties (a sole trader's
--     name is personal data), so erasure must be possible. Contrast the claim ledger, which holds no
--     personal data and refuses deletion.
--   - Sectors reuse the existing trade vocabulary; HS chapters reuse hs_chapters_valid (0009).
-- =============================================================================

CREATE FUNCTION iso3_codes_valid(codes TEXT[]) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT coalesce(bool_and(code ~ '^[A-Z]{3}$'), true) FROM unnest(codes) AS code
$$;

CREATE TABLE company_profiles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    /** Stable across versions of the same company's profile. */
    company_id UUID NOT NULL,
    version INT NOT NULL CHECK (version >= 1),

    display_name TEXT NOT NULL CHECK (length(btrim(display_name)) > 0),
    roles TEXT[] NOT NULL CHECK (
        cardinality(roles) > 0
        AND roles <@ ARRAY['manufacturer', 'contractor', 'distributor', 'importer', 'exporter', 'other']::text[]
    ),
    /** Trade vocabulary (trade_categories), enforced by trigger. */
    trades TEXT[] NOT NULL DEFAULT '{}',
    hs_chapters SMALLINT[] NOT NULL DEFAULT '{}' CHECK (hs_chapters_valid(hs_chapters)),
    origin_countries TEXT[] NOT NULL DEFAULT '{}' CHECK (iso3_codes_valid(origin_countries)),

    /** Why this is being collected, in the company's hearing. Required: no purpose, no profile. */
    purpose TEXT NOT NULL CHECK (length(btrim(purpose)) > 0),
    supplied_by TEXT NOT NULL CHECK (length(btrim(supplied_by)) > 0),
    supplied_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),

    UNIQUE (company_id, version)
);

CREATE INDEX idx_company_profiles_company ON company_profiles (company_id, version DESC);

CREATE FUNCTION enforce_company_profile() RETURNS trigger AS $$
DECLARE
    bad TEXT[];
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'company_profiles is versioned: save a new version instead of updating';
    END IF;
    bad := unknown_trades(NEW.trades);
    IF coalesce(array_length(bad, 1), 0) > 0 THEN
        PERFORM raise_unknown_trades(bad, 'company_profiles.trades');
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER company_profiles_enforce
    BEFORE INSERT OR UPDATE ON company_profiles
    FOR EACH ROW EXECUTE FUNCTION enforce_company_profile();

CREATE VIEW company_profile_current AS
    SELECT DISTINCT ON (company_id) *
      FROM company_profiles
     ORDER BY company_id, version DESC;

COMMENT ON TABLE company_profiles IS
    'What a company says about itself, in categories, with the purpose it was collected for. Versioned; '
    'UPDATE refused, DELETE allowed so erasure is possible. Collection only: no model reads it yet.';
