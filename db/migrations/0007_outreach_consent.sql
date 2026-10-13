-- =============================================================================
-- 0007_outreach_consent.sql — prior consent where the law requires it
--
-- 0006 gave every message an opt-out. That is the whole regime in the US (CAN-SPAM lets a sender mail
-- first and stop on request), but not in Canada or Australia, where a commercial electronic message
-- needs consent BEFORE the first send:
--
--   * Canada, CASL (S.C. 2010, c. 23), s. 6(1)(a) with s. 10(9)-(10). Consent is express, or implied:
--       - existing business relationship: a purchase, contract, barter or accepted opportunity in the
--         2 years before the message, or an inquiry in the previous 6 months (s. 10(10));
--       - conspicuous publication: the address is published by the recipient without a statement
--         refusing unsolicited commercial messages, AND the message is relevant to their business,
--         role or functions (s. 10(9)(b));
--       - disclosure of the address to the sender, on the same terms (s. 10(9)(c)).
--     Withdrawal must take effect no later than 10 business days (s. 11(1)); contact details must stay
--     valid for at least 60 days after sending (s. 6(3)).
--   * Australia, Spam Act 2003 (Cth) s. 16 with Schedule 2: express or inferred consent; a
--     conspicuously published work address with no no-solicitation notice, where the message is
--     relevant to that role, can infer it.
--
-- So a recipient in one of those countries needs a consent record on file, with its basis, its
-- evidence and — for the bases that expire — its expiry. This migration makes that structural: a row
-- cannot be queued or sent to such a recipient without one, whatever the application code does.
--
-- Recipient country is taken from the contractor's jurisdiction boundary (0003). It is a proxy for
-- where the recipient actually is, and a good one here: jurisdiction is derived from the contractor's
-- own location and cannot be set by hand.
--
-- The US is deliberately NOT in `consent_required_countries`: adding it would block all US outreach,
-- which CAN-SPAM permits. Other countries (UK PECR, EU ePrivacy, and others) have their own rules;
-- add a row per country before mailing there.
-- =============================================================================

CREATE TABLE consent_required_countries (
    country_code VARCHAR(3) PRIMARY KEY,
    regime TEXT NOT NULL,
    note TEXT
);

INSERT INTO consent_required_countries (country_code, regime, note) VALUES
    ('CAN', 'CASL S.C. 2010, c. 23, s. 6(1)(a); implied consent s. 10(9)-(10)',
     'Express, or implied via existing business relationship (2 years / 6-month inquiry), conspicuous publication, or disclosure.'),
    ('AUS', 'Spam Act 2003 (Cth) s. 16, Schedule 2',
     'Express or inferred consent; a conspicuously published work address can infer it where the message is relevant to that role.');

CREATE TABLE consent_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email_normalized TEXT NOT NULL
        CHECK (email_normalized = normalize_email(email_normalized) AND email_normalized LIKE '%_@_%'),
    -- Consent belongs to the address, so it survives the contractor row being deleted.
    contractor_id UUID REFERENCES contractors(id) ON DELETE SET NULL,
    basis VARCHAR(40) NOT NULL CHECK (basis IN (
        'express',
        'implied_conspicuous_publication',
        'implied_disclosure',
        'implied_business_relationship',
        'implied_inquiry'
    )),
    /* Where it came from: 'web_form', 'import:<dataset>', 'crm', 'contract'. */
    source VARCHAR(100) NOT NULL,
    /* What would be shown to a regulator: the URL the address was published at, a form submission id,
       a contract reference. Required: consent that cannot be evidenced cannot be relied on. */
    evidence TEXT NOT NULL CHECK (length(btrim(evidence)) > 0),
    effective_from TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    /* NULL means it does not lapse on its own (express consent; publication while it stands). */
    expires_at TIMESTAMP WITH TIME ZONE,
    withdrawn_at TIMESTAMP WITH TIME ZONE,
    recorded_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    note TEXT,
    -- The two bases CASL time-limits must carry their expiry, so nothing relies on them indefinitely.
    CONSTRAINT consent_records_expiry_required
        CHECK (basis NOT IN ('implied_business_relationship', 'implied_inquiry') OR expires_at IS NOT NULL),
    CONSTRAINT consent_records_window CHECK (expires_at IS NULL OR expires_at > effective_from)
);

CREATE INDEX idx_consent_records_address ON consent_records (email_normalized) WHERE withdrawn_at IS NULL;
CREATE INDEX idx_consent_records_contractor ON consent_records (contractor_id);

COMMENT ON TABLE consent_records IS
    'Prior consent to receive commercial email, per address. Required before the first message to a '
    'recipient in any country listed in consent_required_countries; enforced on matched_opportunities.';

-- -----------------------------------------------------------------------------
-- Predicates, shared by the matcher (which skips these contractors before paying for copy) and the
-- trigger below (which is the backstop).
-- -----------------------------------------------------------------------------
CREATE FUNCTION has_active_consent(address TEXT, at_time TIMESTAMP WITH TIME ZONE DEFAULT clock_timestamp())
RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM consent_records cr
         WHERE cr.email_normalized = normalize_email(address)
           AND cr.withdrawn_at IS NULL
           AND cr.effective_from <= at_time
           AND (cr.expires_at IS NULL OR cr.expires_at > at_time)
    )
$$;

/** True when this contractor may lawfully be mailed a first message: consent on file, or none required. */
CREATE FUNCTION outreach_consent_satisfied(contractor UUID) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
    SELECT NOT EXISTS (
        SELECT 1
          FROM contractors c
          JOIN jurisdiction_boundaries jb ON jb.jurisdiction_code = c.jurisdiction
          JOIN consent_required_countries crc ON crc.country_code = jb.country_code
         WHERE c.id = contractor
           AND NOT has_active_consent(c.contact_email)
    )
$$;

-- -----------------------------------------------------------------------------
-- Backstop. Extends 0006's check: suppression, then consent, then the unsubscribe-link invariants, so
-- the most specific reason a message cannot be sent is the one reported.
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

-- An unsubscribe is a withdrawal of consent (CASL s. 11), so it ends the consent records too. Without
-- this, deleting the suppression row would silently revive consent that the recipient had withdrawn.
CREATE FUNCTION withdraw_consent_on_suppression() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE consent_records
       SET withdrawn_at = clock_timestamp()
     WHERE email_normalized = NEW.email_normalized AND withdrawn_at IS NULL;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_email_suppressions_withdraw_consent
    AFTER INSERT ON email_suppressions
    FOR EACH ROW EXECUTE FUNCTION withdraw_consent_on_suppression();
