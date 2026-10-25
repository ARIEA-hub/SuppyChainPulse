-- =============================================================================
-- 0022_regulatory_sources.sql — where rules come from, and the queue between a rule and a policy
--
-- Until now every row in `regulatory_policies` was written by the demo seed. The machinery that
-- *uses* a policy is real — a requirement cites one, the intimation names the rule and its
-- enforcement date, the sender delivers it — but nothing connected that machinery to an official
-- source, so the first link in the chain was a person typing.
--
-- Two things this adds, and one it deliberately does not.
--
-- **Provenance.** A policy that drives outreach to real businesses has to be citable back to the
-- document it came from: which register, which document number, published when, retrieved when,
-- and the text as it read at the time. Without that, "this requirement is driven by EPA Section
-- 111" is an assertion nobody can check.
--
-- **A review queue.** Fetched documents land in `policy_candidates`, not in `regulatory_policies`.
-- A candidate becomes a policy only when a named person says which trades it affects and which
-- jurisdiction it binds. That is not timidity about automation — it is that the mapping genuinely
-- cannot be derived. A Federal Register rule states a CFR title and part and an agency; it does not
-- state "hvac", and `upsertPolicy` already refuses to guess at an unrecognised trade rather than
-- silently matching nobody. Promoting on a guess would send real email to real firms about a rule
-- that does not apply to them.
--
-- **What it does not add: automatic promotion.** There is no code path from a fetch to a live
-- policy. The suggestion column is advisory and is never read by the promote path.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The registry of sources.
--
-- Rows, not code, so adding a register is an operations act with a licence note attached rather
-- than a deployment. `licence_note` is not decoration: ACLED was already rejected on its terms, and
-- the next source will have terms too.
-- -----------------------------------------------------------------------------
CREATE TABLE regulatory_sources (
    code VARCHAR(40) PRIMARY KEY CHECK (code ~ '^[A-Z0-9_]+$'),
    name TEXT NOT NULL CHECK (length(btrim(name)) > 0),

    /** Where a human goes to read it. */
    homepage TEXT NOT NULL,
    /** Base of the machine interface, when there is one. NULL means this source is manual. */
    api_base TEXT,

    /**
     * The jurisdiction a document from this source binds unless the document says otherwise. Must
     * already have a boundary: a policy scoped to a jurisdiction with no geometry reaches nobody,
     * and finding that out after ingestion is worse than refusing at registration.
     */
    default_jurisdiction VARCHAR(100) NOT NULL REFERENCES jurisdiction_boundaries(jurisdiction_code),

    licence_note TEXT NOT NULL CHECK (length(btrim(licence_note)) > 0),
    enabled BOOLEAN NOT NULL DEFAULT TRUE,

    last_polled_at TIMESTAMP WITH TIME ZONE,
    /** Newest publication date seen, so the next poll asks for documents after it. */
    last_document_date DATE,

    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp()
);

-- -----------------------------------------------------------------------------
-- 2. Provenance on the policy itself.
--
-- Nullable because the demo seed and hand-entered policies predate this and are honest about
-- having no source. A policy that *claims* a source must carry the document number with it.
-- -----------------------------------------------------------------------------
ALTER TABLE regulatory_policies
    ADD COLUMN source_code VARCHAR(40) REFERENCES regulatory_sources(code),
    ADD COLUMN source_document_number TEXT,
    ADD COLUMN source_url TEXT,
    ADD COLUMN published_on DATE,
    ADD COLUMN retrieved_at TIMESTAMP WITH TIME ZONE,
    /** The abstract as it read when retrieved. Registers edit documents after publication. */
    ADD COLUMN source_excerpt TEXT,
    ADD CONSTRAINT regulatory_policies_source_complete
        CHECK (source_code IS NULL OR (source_document_number IS NOT NULL AND retrieved_at IS NOT NULL));

/** One policy per source document: re-promoting the same rule would duplicate the outreach. */
CREATE UNIQUE INDEX uq_policy_source_document
    ON regulatory_policies (source_code, source_document_number)
    WHERE source_code IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 3. The queue.
-- -----------------------------------------------------------------------------
CREATE TABLE policy_candidates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_code VARCHAR(40) NOT NULL REFERENCES regulatory_sources(code) ON DELETE CASCADE,

    /** The register's own identifier. Idempotency key for re-polling. */
    document_number TEXT NOT NULL CHECK (length(btrim(document_number)) > 0),
    title TEXT NOT NULL CHECK (length(btrim(title)) > 0),
    abstract TEXT,
    url TEXT NOT NULL,

    published_on DATE NOT NULL,
    /**
     * When the rule bites. Frequently absent — a rule can be effective on publication, on a
     * contingency, or in parts. NULL is kept as NULL rather than defaulted to the publication
     * date, because a wrong enforcement date is the one field that would make an intimation lie.
     */
    effective_on DATE,

    /** Issuing bodies, and the CFR (or equivalent) citations, as the register gave them. */
    agencies TEXT[] NOT NULL DEFAULT '{}',
    citations JSONB NOT NULL DEFAULT '[]'::jsonb,
    /** The record as retrieved, so a mapping decision can be re-examined against what was read. */
    raw JSONB NOT NULL,

    /**
     * Trades the vocabulary matcher found in the title and abstract. **Advisory, and weak.** On the
     * first real poll it fired on one document in thirty-one, and that hit was "Mason District
     * Hospital Heliport" matching `masonry`. Nothing reads it when promoting; it exists only to put
     * a guess in front of a reviewer who can reject it at a glance.
     */
    suggested_trades TEXT[] NOT NULL DEFAULT '{}',

    /**
     * Triage by CFR citation, which — unlike prose — is a structured statement of which body of law
     * a rule amends. `unknown` is the default and never means "ignore": a rule with no citation is
     * precisely the kind the map cannot speak about, and dropping those would be discarding records
     * while reporting success.
     */
    scope VARCHAR(12) NOT NULL DEFAULT 'unknown'
        CHECK (scope IN ('in_scope', 'out_of_scope', 'unknown')),
    scope_reason TEXT NOT NULL DEFAULT '',

    status VARCHAR(10) NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'promoted', 'dismissed')),
    promoted_policy_id UUID REFERENCES regulatory_policies(id) ON DELETE SET NULL,
    reviewed_by TEXT,
    reviewed_at TIMESTAMP WITH TIME ZONE,
    dismissed_reason TEXT,

    retrieved_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),

    UNIQUE (source_code, document_number),
    CONSTRAINT candidate_promotion_attributed
        CHECK (status <> 'promoted' OR (reviewed_by IS NOT NULL AND promoted_policy_id IS NOT NULL)),
    CONSTRAINT candidate_dismissal_explained
        CHECK (status <> 'dismissed'
               OR (reviewed_by IS NOT NULL AND length(btrim(coalesce(dismissed_reason, ''))) > 0)),
    CONSTRAINT candidate_review_timed
        CHECK ((status = 'new') = (reviewed_at IS NULL))
);

CREATE INDEX idx_candidates_pending ON policy_candidates (published_on DESC) WHERE status = 'new';
-- The reviewer's actual working set: what is waiting and not already triaged away.
CREATE INDEX idx_candidates_reviewable ON policy_candidates (scope, published_on DESC)
    WHERE status = 'new' AND scope <> 'out_of_scope';
CREATE INDEX idx_candidates_source ON policy_candidates (source_code, published_on DESC);

/**
 * A review is a decision, and decisions here are not quietly reversed: the same rule being
 * promoted, then dismissed, then promoted again would leave no account of why the current state is
 * current. Re-polling may refresh an unreviewed candidate's text; it may not touch a reviewed one.
 */
CREATE FUNCTION protect_reviewed_candidates() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.status <> 'new' THEN
        RAISE EXCEPTION 'candidate % was already %, by %; a review is not revisited',
            OLD.document_number, OLD.status, coalesce(OLD.reviewed_by, 'unknown')
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_policy_candidates_review_once
    BEFORE UPDATE ON policy_candidates
    FOR EACH ROW EXECUTE FUNCTION protect_reviewed_candidates();

-- -----------------------------------------------------------------------------
-- 4. The sources that are actually usable today.
--
-- Only one, and that is the honest state of it. The Federal Register publishes a free, keyless
-- JSON API over every rule in the daily issue, including the state-program approvals that reach
-- state law through a federal instrument. EUR-Lex requires registration for its web service, the
-- Indian e-Gazette publishes no machine interface at all, and no US state offers a uniform one —
-- those are manual sources and are not registered here pretending otherwise.
-- -----------------------------------------------------------------------------
INSERT INTO regulatory_sources (code, name, homepage, api_base, default_jurisdiction, licence_note)
VALUES (
    'US_FEDERAL_REGISTER',
    'United States Federal Register',
    'https://www.federalregister.gov',
    'https://www.federalregister.gov/api/v1',
    'US-FEDERAL',
    'US Government work, not subject to copyright (17 U.S.C. 105). Public API, no key, no stated '
    'rate limit; be polite anyway. Documents are occasionally corrected after publication, which '
    'is why the retrieved text is kept alongside the link.'
);

COMMENT ON TABLE policy_candidates IS
    'Documents fetched from an official register, awaiting a person to map them to trades and a '
    'jurisdiction. Nothing here becomes a regulatory_policy automatically: the mapping cannot be '
    'derived from the document, and a wrong one sends real email about a rule that does not apply.';
