-- =============================================================================
-- 0006_outreach_compliance_and_policy_trades.sql
--
-- 1. A regulatory policy must name at least one trade.
--    `affected_trades && required_trades` is never true for an empty array, so a policy stored with
--    '{}' passed every other check and then silently matched nothing, ever. `upsertPolicy` already
--    refused it; this closes the path around it (scripts, manual fixes, future writers).
--
-- 2. Outreach compliance: suppression list, unsubscribe tokens, and a database backstop.
--    Commercial email law requires a working opt-out, honoured promptly and permanently:
--      * US CAN-SPAM (15 U.S.C. 7704; 16 CFR 316): opt-out honoured within 10 business days,
--        mechanism working for at least 30 days after sending, valid physical postal address;
--      * Canada CASL (S.C. 2010, c. 23, s. 11; CRTC regs): unsubscribe honoured within 10 business
--        days, mechanism valid for at least 60 days; sender identification and mailing address;
--      * Australia Spam Act 2003 (s. 18): functional unsubscribe honoured within 5 business days.
--    Here an unsubscribe takes effect immediately and tokens do not expire, which satisfies all three.
--
--    Invariants enforced below, whatever code path writes the row:
--      * a row cannot enter 'outreach_queued' / 'outreach_sent' for a suppressed address;
--      * such a row must carry an unsubscribe token issued for the contractor's CURRENT address, and
--        its copy must contain that token (the footer's unsubscribe link);
--      * suppressing an address immediately moves its pending rows to the terminal 'suppressed' status;
--      * changing a contractor's address sends its queued rows back to 'detected', so they are
--        re-composed with a token for the new address;
--      * an opt-out ('unsubscribe' / 'complaint') cannot be deleted. Re-mailing someone who opted out
--        needs their fresh affirmative consent, which is a process, not a DELETE.
--
--    Consent is NOT solved here. CASL and the Spam Act require consent (express, or implied from a
--    conspicuously published business address with no "no solicitation" statement) before the first
--    message; a footer and a suppression list do not supply it.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Policies must name a trade.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
    offenders TEXT;
BEGIN
    SELECT string_agg(policy_code, ', ' ORDER BY policy_code) INTO offenders
      FROM regulatory_policies WHERE cardinality(affected_trades) = 0;
    IF offenders IS NOT NULL THEN
        RAISE EXCEPTION
            'regulatory policies with no affected trades cannot match any contractor: %. '
            'Set their trades with upsertPolicy (lib/ingestion/policies.ts), or delete them, then re-run this migration.',
            offenders;
    END IF;
END;
$$;

ALTER TABLE regulatory_policies
    ADD CONSTRAINT regulatory_policies_affected_trades_nonempty CHECK (cardinality(affected_trades) > 0);

-- -----------------------------------------------------------------------------
-- 2a. Addresses. One normal form everywhere a suppression is looked up. Lower-casing the local part
--     can over-suppress a case-sensitive mailbox, which is the safe direction for an opt-out.
-- -----------------------------------------------------------------------------
CREATE FUNCTION normalize_email(address TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT lower(btrim(address))
$$;

CREATE INDEX idx_contractors_email_normalized ON contractors (normalize_email(contact_email));

CREATE TABLE email_suppressions (
    email_normalized TEXT PRIMARY KEY
        CHECK (email_normalized = normalize_email(email_normalized) AND email_normalized LIKE '%_@_%'),
    reason VARCHAR(20) NOT NULL
        CHECK (reason IN ('unsubscribe', 'complaint', 'hard_bounce', 'manual', 'legal_request')),
    -- Where it came from: 'one_click' (RFC 8058 POST), 'web_form', 'admin', 'bounce_webhook', ...
    source VARCHAR(50) NOT NULL,
    note TEXT,
    suppressed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp()
);

COMMENT ON TABLE email_suppressions IS
    'Addresses that must never receive outreach. Checked by the matcher before copy is generated and '
    'enforced on matched_opportunities by trigger. Opt-outs cannot be deleted.';

-- Tokens are per address, not per message: one link keeps working for every message ever sent to
-- that address, including after the contractor record is deleted (no FK on purpose).
CREATE TABLE unsubscribe_tokens (
    token UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email_normalized TEXT NOT NULL UNIQUE
        CHECK (email_normalized = normalize_email(email_normalized) AND email_normalized LIKE '%_@_%'),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE matched_opportunities
    ADD COLUMN unsubscribe_token UUID REFERENCES unsubscribe_tokens(token) ON DELETE RESTRICT;

ALTER TABLE matched_opportunities DROP CONSTRAINT matched_opportunities_match_status_check;
ALTER TABLE matched_opportunities
    ADD CONSTRAINT matched_opportunities_match_status_check
        CHECK (match_status IN ('detected', 'outreach_queued', 'outreach_sent', 'replied', 'bid_submitted',
                                'declined', 'suppressed'));

-- -----------------------------------------------------------------------------
-- 2b. Backstop on every outreach row.
-- -----------------------------------------------------------------------------
CREATE FUNCTION enforce_outreach_compliance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    recipient TEXT;
    token_address TEXT;
BEGIN
    IF NEW.match_status NOT IN ('outreach_queued', 'outreach_sent') THEN
        RETURN NEW;
    END IF;

    SELECT normalize_email(c.contact_email) INTO recipient FROM contractors c WHERE c.id = NEW.contractor_id;

    IF EXISTS (SELECT 1 FROM email_suppressions es WHERE es.email_normalized = recipient) THEN
        RAISE EXCEPTION 'suppression list: % has opted out or is suppressed; outreach is not permitted', recipient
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

CREATE TRIGGER trg_matched_opportunities_outreach_compliance
    BEFORE INSERT OR UPDATE OF match_status, generated_copy, unsubscribe_token, contractor_id ON matched_opportunities
    FOR EACH ROW EXECUTE FUNCTION enforce_outreach_compliance();

-- Suppressing an address takes effect at once on everything not yet sent.
CREATE FUNCTION apply_email_suppression() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE matched_opportunities mo
       SET match_status = 'suppressed'
      FROM contractors c
     WHERE mo.contractor_id = c.id
       AND normalize_email(c.contact_email) = NEW.email_normalized
       AND mo.match_status IN ('detected', 'outreach_queued');
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_email_suppressions_apply
    AFTER INSERT ON email_suppressions
    FOR EACH ROW EXECUTE FUNCTION apply_email_suppression();

CREATE FUNCTION protect_opt_outs() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.reason IN ('unsubscribe', 'complaint') THEN
        RAISE EXCEPTION
            'opt-out for % cannot be deleted or weakened: re-mailing requires the recipient''s fresh consent',
            OLD.email_normalized
            USING ERRCODE = '23514';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE TRIGGER trg_email_suppressions_protect
    BEFORE DELETE OR UPDATE OF email_normalized, reason ON email_suppressions
    FOR EACH ROW EXECUTE FUNCTION protect_opt_outs();

-- A queued message was composed for the old address; re-compose it for the new one.
CREATE FUNCTION requeue_on_address_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE matched_opportunities
       SET match_status = 'detected', unsubscribe_token = NULL
     WHERE contractor_id = NEW.id AND match_status = 'outreach_queued';
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_contractors_address_change
    AFTER UPDATE OF contact_email ON contractors
    FOR EACH ROW
    WHEN (normalize_email(OLD.contact_email) IS DISTINCT FROM normalize_email(NEW.contact_email))
    EXECUTE FUNCTION requeue_on_address_change();
