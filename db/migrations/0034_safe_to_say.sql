-- =============================================================================
-- 0034_safe_to_say.sql — a place to say something looked wrong (built, switched off)
--
-- See docs/SAFE_TO_SAY.md and ADR 0001. Built switched off, awaiting legal review. The design choices
-- here are privacy choices:
--
--   - NO FREE TEXT. A narrative can incriminate; a category cannot.
--   - A DATE, NOT A TIMESTAMP. A precise time could be matched against a login to re-identify a
--     reporter who chose not to be named.
--   - IDENTITY IN ITS OWN TABLE, written only if the person ticked "keep my name". Reading it is
--     logged (who and why) in an append-only table before anything is returned.
--   - CONSENT TO TRAIN IS SEPARATE, OFF BY DEFAULT, VERSIONED, AND WITHDRAWABLE. Withdrawal turns
--     processing off and the lesson drops out of the training view at once.
--   - The training view carries no identity and only a month, never a day.
-- =============================================================================

CREATE TABLE safe_to_say_reports (
    report_key UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    category VARCHAR(40) NOT NULL CHECK (category IN (
        'claim_looked_wrong', 'rule_unclear', 'rule_missed', 'customs_or_classification_question',
        'supplier_or_screening_concern', 'data_looks_stale', 'tone_or_wording', 'other'
    )),
    /** The lawful way forward the person chose or was offered. 'none_found' is a valid answer. */
    lawful_alternative VARCHAR(40) NOT NULL CHECK (lawful_alternative IN (
        'correct_the_record', 'redraft_message', 'refresh_the_register_check', 'ask_the_issuing_agency',
        'consult_customs_broker', 'consult_trade_attorney', 'voluntary_disclosure_with_counsel', 'none_found'
    )),
    outcome VARCHAR(10) NOT NULL CHECK (outcome IN ('resolved', 'open', 'unknown')),
    training_consent BOOLEAN NOT NULL DEFAULT FALSE,
    consent_version VARCHAR(60),
    consent_withdrawn_at TIMESTAMPTZ,
    created_on DATE NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date,

    CONSTRAINT consent_names_its_wording CHECK (training_consent = FALSE OR consent_version IS NOT NULL),
    CONSTRAINT withdrawal_means_no_consent CHECK (consent_withdrawn_at IS NULL OR training_consent = FALSE)
);

CREATE TABLE safe_to_say_identities (
    report_key UUID PRIMARY KEY REFERENCES safe_to_say_reports (report_key) ON DELETE CASCADE,
    reporter TEXT NOT NULL CHECK (length(btrim(reporter)) > 0),
    kept_on DATE NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date
);

CREATE TABLE safe_to_say_identity_reads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    report_key UUID NOT NULL,
    read_by TEXT NOT NULL CHECK (length(btrim(read_by)) > 0),
    why TEXT NOT NULL CHECK (length(btrim(why)) > 0),
    read_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION protect_safe_to_say_reads() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'safe_to_say_identity_reads is append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER safe_to_say_reads_protect
    BEFORE UPDATE OR DELETE ON safe_to_say_identity_reads
    FOR EACH ROW EXECUTE FUNCTION protect_safe_to_say_reads();

-- A report can change in one way only: consent withdrawn. Deleting a whole report stays allowed (erasure).
CREATE FUNCTION protect_safe_to_say_reports() RETURNS trigger AS $$
BEGIN
    IF NOT (OLD.training_consent = TRUE AND NEW.training_consent = FALSE AND NEW.consent_withdrawn_at IS NOT NULL
            AND NEW.report_key = OLD.report_key AND NEW.category = OLD.category
            AND NEW.lawful_alternative = OLD.lawful_alternative AND NEW.outcome = OLD.outcome
            AND NEW.created_on = OLD.created_on) THEN
        RAISE EXCEPTION 'a safe_to_say report can only be changed by withdrawing consent';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER safe_to_say_reports_protect
    BEFORE UPDATE ON safe_to_say_reports
    FOR EACH ROW EXECUTE FUNCTION protect_safe_to_say_reports();

-- What a future model may learn from: consented, not withdrawn, no identity, month only.
CREATE VIEW safe_to_say_training_lessons AS
    SELECT category, lawful_alternative, outcome, date_trunc('month', created_on)::date AS month
      FROM safe_to_say_reports
     WHERE training_consent = TRUE AND consent_withdrawn_at IS NULL;

COMMENT ON TABLE safe_to_say_reports IS
    'Coarse reports that something looked wrong. No free text, no name, a date not a time. Built switched off.';
