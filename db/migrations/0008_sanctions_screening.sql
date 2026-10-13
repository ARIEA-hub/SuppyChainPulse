-- =============================================================================
-- 0008_sanctions_screening.sql — denied-party screening, enforced in the database
--
-- US sanctions are strict liability: dealing with a designated party is a violation whether or not
-- anyone intended it, and whether or not the list was checked. So screening cannot be a step the
-- application layer is trusted to remember. This migration makes it a precondition of outreach, in
-- the same place the privacy gate, the suppression list and the consent gate already live.
--
-- Three things follow from strict liability, and each is a design decision below:
--
--   1. FAIL CLOSED. `contractor_screening_ok` is false when a contractor has never been screened.
--      No row means no send — the same shape as consent (0007), not a default of "probably fine".
--   2. A CLEAR RESULT EXPIRES WHEN THE LIST MOVES. A screening performed against yesterday's list
--      says nothing about today's designations, so a newly retrieved snapshot invalidates every
--      earlier clear result: everyone must be re-screened before the next send. This is why
--      `sanctions_list_snapshots` records `retrieved_at` per list and the gate compares against it.
--   3. RESULTS ARE EVIDENCE. `contractor_screening_results` is an append-only log of what was
--      screened, against which snapshots, and what matched — what a regulator or auditor would be
--      shown. Nothing here rewrites or deletes a result.
--
-- What this migration does NOT do, deliberately:
--   * It does not fetch anything. `cached_denied_parties` is a local cache; populating it from OFAC,
--     the EU CFSP list and UK HMT is an operations task with its own review (see the manual
--     ingestion spec), not an uncontrolled network dependency inside the matcher.
--   * It does not do fuzzy name matching. Exact and alias matching is deterministic and testable;
--     transliteration and phonetic variants are exactly where screening gets hard, and a wrong
--     answer there is a legal problem rather than a UX one. `name_similarity` exists in the schema
--     for a scored engine to write into, and the only verdict such an engine may reach on its own is
--     `review` — never `clear`.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Normal forms. Both functions are IMMUTABLE so generated columns and indexes can use them.
-- -----------------------------------------------------------------------------

/** Case, punctuation and spacing folded away: "Al-Mazraa Trading Co." -> "AL MAZRAA TRADING CO". */
CREATE FUNCTION normalize_party_name(name TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT nullif(
        btrim(regexp_replace(regexp_replace(upper(coalesce(name, '')), '[^A-Z0-9]+', ' ', 'g'), '\s+', ' ', 'g')),
        ''
    )
$$;

/**
 * The same, with one trailing legal-form token removed, so "ACME TRADING LLC" and "ACME TRADING"
 * meet. Only the last token is stripped: "LTD HOLDINGS GROUP" keeps its leading LTD, which is part
 * of the name rather than a suffix.
 */
CREATE FUNCTION strip_entity_suffix(normalized_name TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT nullif(
        btrim(regexp_replace(
            coalesce(normalized_name, ''),
            ' (LLC|LLP|LP|INC|INCORPORATED|CORP|CORPORATION|CO|COMPANY|LTD|LIMITED|PLC|GMBH|AG|SA|SAS|SARL|SRL|SPA|BV|NV|AB|AS|OY|PTE|PVT|PT|JSC|OOO|OAO|ZAO|KK|KG|DOO|AD)$',
            '', 'g')),
        ''
    )
$$;

/** Identifiers compare without separators or case: "GB 123 456 789" -> "GB123456789". */
CREATE FUNCTION normalize_identifier(value TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT nullif(upper(regexp_replace(coalesce(value, ''), '[^A-Za-z0-9]+', '', 'g')), '')
$$;

-- -----------------------------------------------------------------------------
-- 2. The cached lists. One snapshot per retrieval, so "what did we screen against" is answerable
--    months later, and so a refresh is an event the gate can notice.
-- -----------------------------------------------------------------------------
CREATE TABLE sanctions_list_snapshots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    list_source VARCHAR(20) NOT NULL
        CHECK (list_source IN ('OFAC_SDN', 'OFAC_CONSOLIDATED', 'EU_CFSP', 'UK_HMT')),
    /** The publisher's own version stamp for the file, not when we fetched it. */
    source_published_at TIMESTAMP WITH TIME ZONE NOT NULL,
    retrieved_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    record_count INT NOT NULL CHECK (record_count >= 0),
    /** Of the retrieved file: proves which bytes were screened against. */
    sha256 CHAR(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    source_url TEXT NOT NULL,
    /** Set when a newer snapshot of the same list replaces this one. */
    superseded_at TIMESTAMP WITH TIME ZONE,
    note TEXT,
    -- Lets cached_denied_parties carry its list_source and still be provably consistent (composite FK).
    UNIQUE (id, list_source)
);

CREATE UNIQUE INDEX idx_sanctions_snapshot_current
    ON sanctions_list_snapshots (list_source) WHERE superseded_at IS NULL;

COMMENT ON TABLE sanctions_list_snapshots IS
    'One row per retrieval of a denied-party list. A new row (superseding the old) invalidates every '
    'earlier clear screening result: see contractor_screening_ok.';

CREATE TABLE cached_denied_parties (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    snapshot_id UUID NOT NULL REFERENCES sanctions_list_snapshots(id) ON DELETE CASCADE,
    list_source VARCHAR(20) NOT NULL,
    /** The publisher's identifier (OFAC uid, EU logical id, UK group id). */
    source_uid TEXT NOT NULL,
    party_type VARCHAR(20) NOT NULL
        CHECK (party_type IN ('entity', 'individual', 'vessel', 'aircraft', 'unknown')),
    primary_name TEXT NOT NULL,
    programs TEXT[] NOT NULL DEFAULT '{}',
    country_codes TEXT[] NOT NULL DEFAULT '{}',
    listed_on DATE,
    /** The upstream record as received, so a mapping bug can be re-derived rather than re-fetched. */
    raw JSONB,
    UNIQUE (snapshot_id, source_uid),
    FOREIGN KEY (snapshot_id, list_source) REFERENCES sanctions_list_snapshots(id, list_source)
);

CREATE INDEX idx_denied_parties_snapshot ON cached_denied_parties (snapshot_id);

-- Names live in their own table because aliases are the point: a designated entity is usually listed
-- under several spellings, and screening only the primary name misses most real hits.
CREATE TABLE cached_denied_party_names (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    denied_party_id UUID NOT NULL REFERENCES cached_denied_parties(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    name_type VARCHAR(20) NOT NULL
        CHECK (name_type IN ('primary', 'aka', 'fka', 'transliteration', 'low_quality_aka')),
    normalized_name TEXT GENERATED ALWAYS AS (normalize_party_name(name)) STORED,
    core_name TEXT GENERATED ALWAYS AS (strip_entity_suffix(normalize_party_name(name))) STORED
);

CREATE INDEX idx_denied_names_normalized ON cached_denied_party_names (normalized_name);
CREATE INDEX idx_denied_names_core ON cached_denied_party_names (core_name);
CREATE INDEX idx_denied_names_party ON cached_denied_party_names (denied_party_id);

CREATE TABLE cached_denied_party_identifiers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    denied_party_id UUID NOT NULL REFERENCES cached_denied_parties(id) ON DELETE CASCADE,
    id_type VARCHAR(20) NOT NULL
        CHECK (id_type IN ('tax_id', 'vat', 'lei', 'registration', 'passport', 'national_id', 'other')),
    id_value TEXT NOT NULL,
    normalized_value TEXT GENERATED ALWAYS AS (normalize_identifier(id_value)) STORED,
    -- An LEI is 20 characters (ISO 17442). A malformed one would never match and must not look screened.
    CONSTRAINT denied_identifier_lei_format
        CHECK (id_type <> 'lei' OR normalize_identifier(id_value) ~ '^[A-Z0-9]{18}[0-9]{2}$')
);

CREATE INDEX idx_denied_identifiers_lookup
    ON cached_denied_party_identifiers (id_type, normalized_value);
CREATE INDEX idx_denied_identifiers_party ON cached_denied_party_identifiers (denied_party_id);

-- -----------------------------------------------------------------------------
-- 3. What a contractor is screened BY. company_name is a trading name; screening needs the legal one
--    and whatever identifiers exist, because names collide and identifiers do not.
-- -----------------------------------------------------------------------------
ALTER TABLE contractors
    ADD COLUMN legal_name TEXT,
    ADD COLUMN tax_identifier TEXT,
    ADD COLUMN lei CHAR(20);

ALTER TABLE contractors
    ADD CONSTRAINT contractors_lei_format CHECK (lei IS NULL OR lei ~ '^[A-Z0-9]{18}[0-9]{2}$');

COMMENT ON COLUMN contractors.legal_name IS
    'Registered legal name, screened against the denied-party lists. NULL falls back to company_name, '
    'which is weaker evidence: collect it during onboarding.';

-- -----------------------------------------------------------------------------
-- 4. Results: append-only evidence.
-- -----------------------------------------------------------------------------
CREATE TABLE contractor_screening_results (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    contractor_id UUID NOT NULL REFERENCES contractors(id) ON DELETE CASCADE,
    screened_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    decision VARCHAR(10) NOT NULL CHECK (decision IN ('clear', 'blocked', 'review')),
    /** Exactly what was compared, so a later dispute does not depend on the contractor row being unchanged. */
    screened_name TEXT NOT NULL,
    screened_tax_identifier TEXT,
    screened_lei TEXT,
    matched_party_id UUID REFERENCES cached_denied_parties(id) ON DELETE SET NULL,
    match_basis VARCHAR(24)
        CHECK (match_basis IN ('name_exact', 'core_name_exact', 'alias_exact', 'tax_id', 'lei', 'name_similarity')),
    match_score NUMERIC(4, 3) CHECK (match_score >= 0 AND match_score <= 1),
    /** The snapshots in force when this ran. */
    snapshot_ids UUID[] NOT NULL DEFAULT '{}',
    decided_by TEXT NOT NULL DEFAULT 'automatic',
    note TEXT,
    -- A clear result has nothing matched; a block or a review must name what it matched.
    CONSTRAINT screening_match_consistent
        CHECK ((decision = 'clear') = (matched_party_id IS NULL AND match_basis IS NULL))
);

CREATE INDEX idx_screening_contractor_recent
    ON contractor_screening_results (contractor_id, screened_at DESC);

CREATE FUNCTION reject_screening_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION
        'contractor_screening_results is append-only: a screening result is evidence of what was '
        'checked at a point in time. Record a new result instead of changing %', OLD.id
        USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER trg_screening_results_append_only
    BEFORE UPDATE OR DELETE ON contractor_screening_results
    FOR EACH ROW EXECUTE FUNCTION reject_screening_mutation();

/** The result that counts for each contractor: the most recent one. */
CREATE VIEW contractor_latest_screening AS
SELECT DISTINCT ON (contractor_id)
       contractor_id, id AS screening_id, screened_at, decision, matched_party_id, match_basis, match_score
  FROM contractor_screening_results
 ORDER BY contractor_id, screened_at DESC, id;

-- -----------------------------------------------------------------------------
-- 5. The gate.
-- -----------------------------------------------------------------------------

/**
 * True when this contractor may lawfully be contacted: a clear result, recent enough, and taken
 * against lists no older than the ones currently loaded.
 *
 * `max_age` is a backstop for lists that stop being refreshed. Keep SCREENING_MAX_AGE_DAYS in
 * lib/compliance/sanctions-gate.ts equal to it, so the application and the database agree.
 */
CREATE FUNCTION contractor_screening_ok(contractor UUID, max_age INTERVAL DEFAULT INTERVAL '30 days')
RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1
          FROM contractor_latest_screening s
         WHERE s.contractor_id = contractor
           AND s.decision = 'clear'
           AND s.screened_at > clock_timestamp() - max_age
           -- Any list retrieved after this result was taken makes it out of date.
           AND NOT EXISTS (
               SELECT 1 FROM sanctions_list_snapshots snap
                WHERE snap.superseded_at IS NULL AND snap.retrieved_at > s.screened_at
           )
    )
$$;

COMMENT ON FUNCTION contractor_screening_ok(UUID, INTERVAL) IS
    'Fail-closed: false for a contractor never screened, screened too long ago, screened before the '
    'current list snapshots, or whose latest result is blocked or review.';

-- -----------------------------------------------------------------------------
-- 6. Enforcement. Re-declares the 0006/0007 checks UNCHANGED and adds screening as the first legal
--    stop, so the error names the most serious reason a message cannot be sent.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION enforce_outreach_compliance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    recipient TEXT;
    token_address TEXT;
    country VARCHAR(3);
BEGIN
    IF NEW.match_status NOT IN ('outreach_queued', 'outreach_sent') THEN
        RETURN NEW;
    END IF;

    SELECT normalize_email(c.contact_email) INTO recipient FROM contractors c WHERE c.id = NEW.contractor_id;

    IF EXISTS (SELECT 1 FROM email_suppressions es WHERE es.email_normalized = recipient) THEN
        RAISE EXCEPTION 'suppression list: % has opted out or is suppressed; outreach is not permitted', recipient
            USING ERRCODE = '23514';
    END IF;

    -- Strict-liability stop: no current clear screening, no contact. 0008.
    IF NOT contractor_screening_ok(NEW.contractor_id) THEN
        RAISE EXCEPTION
            'sanctions screening: contractor % has no current clear screening result; outreach is not permitted',
            NEW.contractor_id
            USING ERRCODE = '23514';
    END IF;

    IF NOT outreach_consent_satisfied(NEW.contractor_id) THEN
        SELECT jb.country_code INTO country
          FROM contractors c JOIN jurisdiction_boundaries jb ON jb.jurisdiction_code = c.jurisdiction
         WHERE c.id = NEW.contractor_id;
        RAISE EXCEPTION
            'consent required: % is in %, which requires consent before the first commercial message; '
            'no active consent_records row exists', recipient, country
            USING ERRCODE = '23514';
    END IF;

    IF NEW.unsubscribe_token IS NULL THEN
        RAISE EXCEPTION 'outreach compliance: match % has no unsubscribe token', NEW.id
            USING ERRCODE = '23514';
    END IF;

    SELECT ut.email_normalized INTO token_address FROM unsubscribe_tokens ut WHERE ut.token = NEW.unsubscribe_token;
    IF token_address IS DISTINCT FROM recipient THEN
        RAISE EXCEPTION 'outreach compliance: unsubscribe token of match % was issued for a different address', NEW.id
            USING ERRCODE = '23514';
    END IF;

    IF NEW.generated_copy IS NULL OR position(NEW.unsubscribe_token::text IN NEW.generated_copy) = 0 THEN
        RAISE EXCEPTION 'outreach compliance: copy for match % does not contain its unsubscribe link', NEW.id
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

-- A blocked screening result withdraws anything already queued, the way a suppression does (0006).
CREATE FUNCTION apply_screening_block() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.decision = 'clear' THEN
        RETURN NEW;
    END IF;
    UPDATE matched_opportunities
       SET match_status = 'suppressed'
     WHERE contractor_id = NEW.contractor_id
       AND match_status IN ('detected', 'outreach_queued');
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_screening_results_apply_block
    AFTER INSERT ON contractor_screening_results
    FOR EACH ROW EXECUTE FUNCTION apply_screening_block();
