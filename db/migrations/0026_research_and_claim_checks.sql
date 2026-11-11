-- =============================================================================
-- 0026_research_and_claim_checks.sql — checking what we say, and finding what we hold
--
-- Three additions, all in service of one rule: a claim that leaves this system should have been
-- checked against something that is not the claim.
--
-- **claim_checks** records each check of a factual claim — "this rule takes effect on 2027-06-30",
-- "400 units", "within 23 weeks" — against the record it should agree with, and what was found.
-- It is a ledger, append-only, for the reason the calibration and delivery ledgers are: the value
-- of a check is that it can be looked at afterwards, and a table that can be edited cannot be
-- trusted to say what was found. It also feeds back: a source whose documents are later found to
-- have changed has a worse track record than one whose documents have not, and that is read from
-- here rather than asserted.
--
-- **authority_kind** on a source says whether it is the government's own journal of record, a
-- republisher, a third party, or unattributed. Until now every source was treated alike, and "how
-- much should this be believed" had nowhere to be answered.
--
-- **search_vector** on candidates and policies, because finding a rule by what it is about had no
-- index behind it at all. Generated, so it cannot drift from the text it indexes.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. What kind of source is it?
--
--   official_journal      the government's own publication of record (Federal Register, the Official
--                         Journal via EUR-Lex, a gazette)
--   official_republisher  government-run, but republishing someone else's text
--   third_party           everything else: commercial trackers, NGOs, news
--   unattributed          nobody has said, which is the honest default
-- -----------------------------------------------------------------------------
ALTER TABLE regulatory_sources
    ADD COLUMN authority_kind VARCHAR(20) NOT NULL DEFAULT 'unattributed'
        CHECK (authority_kind IN ('official_journal', 'official_republisher', 'third_party', 'unattributed'));

UPDATE regulatory_sources
   SET authority_kind = 'official_journal'
 WHERE code IN ('US_FEDERAL_REGISTER', 'EU_EURLEX', 'IN_EGAZETTE', 'IN_DPIIT_QCO', 'US_STATE_REGISTERS');

-- -----------------------------------------------------------------------------
-- 2. The ledger of claim checks.
-- -----------------------------------------------------------------------------
CREATE TABLE claim_checks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    /**
     * What the claim was made about. No foreign key, deliberately: this is a ledger, and a check
     * of a draft that was later deleted is still a true statement about what was found. It holds
     * rule titles, dates and counts, never a person or a recipient.
     */
    subject_type VARCHAR(12) NOT NULL CHECK (subject_type IN ('intimation', 'policy')),
    subject_id UUID NOT NULL,

    /** A stable name for the kind of claim: `effective_date`, `quantity`, `deadline_weeks`. */
    claim_key VARCHAR(40) NOT NULL CHECK (claim_key ~ '^[a-z][a-z0-9_]*$'),
    claim_text TEXT NOT NULL CHECK (length(btrim(claim_text)) > 0),
    claimed_value TEXT,
    found_value TEXT,

    /**
     * What it was checked against. `database` is our own records, which says whether the text agrees
     * with what we hold. `register` is the issuing body, which says whether what we hold is true.
     * Both are needed: a draft can match a database row that is itself wrong.
     */
    layer VARCHAR(10) NOT NULL CHECK (layer IN ('database', 'register')),
    source_ref TEXT,

    /**
     * verified         the claim and the record agree
     * conflict         they disagree
     * stale            they agreed once and no longer do: a relative claim ("within 23 weeks")
     *                  that was true on the day it was written
     * unverified       there is nothing independent to check it against
     * could_not_check  the check itself failed — which is not the same as passing
     */
    status VARCHAR(16) NOT NULL
        CHECK (status IN ('verified', 'conflict', 'stale', 'unverified', 'could_not_check')),
    detail TEXT,

    checked_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    checked_by TEXT NOT NULL CHECK (length(btrim(checked_by)) > 0),

    CONSTRAINT claim_check_failure_explained
        CHECK (status <> 'could_not_check' OR length(btrim(coalesce(detail, ''))) > 0)
);

CREATE INDEX idx_claim_checks_subject ON claim_checks (subject_type, subject_id, checked_at DESC);
CREATE INDEX idx_claim_checks_status ON claim_checks (status, checked_at DESC);

CREATE FUNCTION protect_claim_checks() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'claim_checks is append-only: a check is a statement about what was found, and cannot be edited or removed'
        USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER trg_claim_checks_append_only
    BEFORE UPDATE OR DELETE ON claim_checks
    FOR EACH ROW EXECUTE FUNCTION protect_claim_checks();

-- -----------------------------------------------------------------------------
-- 3. Finding a rule by what it is about.
--
-- Generated columns, so the index cannot fall behind the text. `english` is a constant, which is
-- what makes the two-argument to_tsvector immutable and therefore allowed here.
-- -----------------------------------------------------------------------------
ALTER TABLE policy_candidates
    ADD COLUMN search_vector tsvector
        GENERATED ALWAYS AS (to_tsvector('english', coalesce(title, '') || ' ' || coalesce(abstract, ''))) STORED;
CREATE INDEX idx_candidates_search ON policy_candidates USING GIN (search_vector);

ALTER TABLE regulatory_policies
    ADD COLUMN search_vector tsvector
        GENERATED ALWAYS AS (to_tsvector('english', coalesce(title, '') || ' ' || coalesce(impact_summary, ''))) STORED;
CREATE INDEX idx_policies_search ON regulatory_policies USING GIN (search_vector);

COMMENT ON TABLE claim_checks IS
    'Append-only ledger of factual claims checked against the record they should agree with. '
    'Two layers: our database, and the issuing body. could_not_check is a status of its own.';
