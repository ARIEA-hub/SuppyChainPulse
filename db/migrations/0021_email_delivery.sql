-- =============================================================================
-- 0021_email_delivery.sql — the sender, and the ledger that makes it answerable
--
-- Everything upstream of this point drafts. Matches reach `outreach_queued` with copy and a footer;
-- intimations reach `approved` with a named approver. Nothing has ever left the building, because
-- no code existed to make it leave. This migration adds that code's record-keeping, and the gate
-- that stands in front of it.
--
-- **Every message that leaves is a row in `email_deliveries` first.** The row is written before the
-- provider is called and settled after, so a send that crashed mid-flight is visible as `sending`
-- rather than invisible. That ordering is also what makes a double-send impossible: a partial unique
-- index allows at most one live delivery per subject, so a second attempt is refused by the database
-- rather than by whichever process happens to look first.
--
-- The compliance checks live on the ledger, not in the sender, and they are re-run at insert time
-- rather than trusted from when the copy was written. That gap is the whole point: copy for a match
-- may have been composed days ago, and an unsubscribe that arrived in between must win. A sender
-- with a bug, a script run by hand, or a future worker nobody has written yet all hit the same wall.
--
-- Two things a counterparty needs before it can be written to at all, and did not have:
--   * an address of its own — a supplier that is not also a contractor had nowhere to receive;
--   * a consent basis in the countries that require one, checked the same way contractors are.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. A counterparty we might write to needs somewhere to write to.
--
-- Stored normalised, like every other address in this schema, so that joins against the suppression
-- list and the token table cannot miss on case alone.
-- -----------------------------------------------------------------------------
ALTER TABLE counterparties
    ADD COLUMN contact_name TEXT,
    ADD COLUMN contact_email TEXT,
    ADD CONSTRAINT counterparties_contact_email_normalized
        CHECK (contact_email IS NULL
               OR (contact_email = normalize_email(contact_email) AND contact_email LIKE '%_@_%'));

CREATE INDEX idx_counterparties_email ON counterparties (contact_email) WHERE contact_email IS NOT NULL;

/**
 * Where an intimation for this counterparty would go: its own address, or the address of the
 * contractor it is linked to. NULL means there is nowhere to send, which the gate treats as a
 * refusal rather than a blank.
 */
CREATE FUNCTION counterparty_recipient(counterparty UUID) RETURNS TEXT
LANGUAGE sql STABLE AS $$
    SELECT coalesce(cp.contact_email, normalize_email(c.contact_email))
      FROM counterparties cp
      LEFT JOIN contractors c ON c.id = cp.contractor_id
     WHERE cp.id = counterparty;
$$;

/**
 * The consent question for a counterparty, asked exactly as `outreach_consent_satisfied` asks it for
 * a contractor: only countries on `consent_required_countries` need a basis, and a missing address
 * fails the check rather than skipping it.
 */
CREATE FUNCTION counterparty_consent_satisfied(counterparty UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT NOT EXISTS (
        SELECT 1
          FROM counterparties cp
          JOIN consent_required_countries crc ON crc.country_code = cp.country_code
         WHERE cp.id = counterparty
           AND NOT has_active_consent(counterparty_recipient(cp.id))
    );
$$;

-- -----------------------------------------------------------------------------
-- 2. When a match was actually sent.
--
-- `outreach_sent` has existed since 0001 and has never been reachable, so nothing in the table
-- violates this and no backfill is needed. Later statuses (`replied`, `bid_submitted`) keep whatever
-- `sent_at` the send wrote.
-- -----------------------------------------------------------------------------
ALTER TABLE matched_opportunities
    ADD COLUMN sent_at TIMESTAMP WITH TIME ZONE,
    ADD CONSTRAINT matched_opportunities_sent_has_time
        CHECK (match_status <> 'outreach_sent' OR sent_at IS NOT NULL);

-- -----------------------------------------------------------------------------
-- 3. The ledger.
-- -----------------------------------------------------------------------------
CREATE TABLE email_deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    /** Which queue this came from. Both are commercial email and both face the same gate. */
    channel VARCHAR(24) NOT NULL
        CHECK (channel IN ('match_outreach', 'requirement_intimation')),
    /** `matched_opportunities.id` or `requirement_intimations.id`, per `channel`. */
    subject_id UUID NOT NULL,

    recipient TEXT NOT NULL
        CHECK (recipient = normalize_email(recipient) AND recipient LIKE '%_@_%'),
    unsubscribe_token UUID NOT NULL REFERENCES unsubscribe_tokens(token) ON DELETE RESTRICT,

    /** What was actually sent, as sent — not a reference to copy that may be rewritten later. */
    subject TEXT NOT NULL CHECK (length(btrim(subject)) > 0),
    rendered_body TEXT NOT NULL CHECK (length(btrim(rendered_body)) > 0),

    provider VARCHAR(16) NOT NULL CHECK (provider IN ('file', 'postmark', 'resend', 'ses')),
    /**
     * Passed to the provider so that a retry after a lost response is deduplicated at their end as
     * well as ours. Derived from the subject row and its attempt, never random.
     */
    idempotency_key TEXT NOT NULL UNIQUE CHECK (length(btrim(idempotency_key)) > 0),

    status VARCHAR(10) NOT NULL DEFAULT 'sending'
        CHECK (status IN ('sending', 'sent', 'failed')),
    provider_message_id TEXT,
    error TEXT,

    /** The operator or process accountable for the attempt, like every other decision here. */
    attempted_by TEXT NOT NULL CHECK (length(btrim(attempted_by)) > 0),
    started_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    completed_at TIMESTAMP WITH TIME ZONE,

    CONSTRAINT delivery_sent_has_provider_id
        CHECK (status <> 'sent' OR provider_message_id IS NOT NULL),
    CONSTRAINT delivery_failed_has_error
        CHECK (status <> 'failed' OR length(btrim(coalesce(error, ''))) > 0),
    CONSTRAINT delivery_settled_has_time
        CHECK ((status = 'sending') = (completed_at IS NULL))
);

/**
 * At most one delivery per subject that is in flight or succeeded. A failed attempt leaves the slot
 * open for a retry; a successful one closes it forever. This is the constraint that makes sending
 * twice impossible, and it holds against two senders running at once.
 */
CREATE UNIQUE INDEX uq_delivery_live_per_subject
    ON email_deliveries (channel, subject_id) WHERE status IN ('sending', 'sent');

CREATE INDEX idx_delivery_recipient ON email_deliveries (recipient, started_at DESC);
CREATE INDEX idx_delivery_unsettled ON email_deliveries (started_at) WHERE status = 'sending';

-- -----------------------------------------------------------------------------
-- 4. The gate. Nothing is written to this table that would be unlawful to send.
--
-- Checked here rather than in the sender because the sender is ordinary code that can be wrong,
-- bypassed by a script, or replaced by a worker written next year. These are the same four duties
-- `enforce_outreach_compliance` applies to a queued match, re-applied at the moment of sending, plus
-- the consent and screening questions that are only answerable per channel.
-- -----------------------------------------------------------------------------
CREATE FUNCTION enforce_delivery_compliance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    token_address TEXT;
    expected_recipient TEXT;
    subject_state TEXT;
    linked_contractor UUID;
    counterparty UUID;
BEGIN
    -- (a) Suppression. Asked first because it outranks every other reason to send.
    IF EXISTS (SELECT 1 FROM email_suppressions es WHERE es.email_normalized = NEW.recipient) THEN
        RAISE EXCEPTION 'suppression list: % has opted out or is suppressed; delivery is not permitted',
            NEW.recipient USING ERRCODE = '23514';
    END IF;

    -- (b) The unsubscribe token must belong to the address being written to, and the body must
    --     actually carry it. A footer for somebody else's address is worse than no footer.
    SELECT ut.email_normalized INTO token_address
      FROM unsubscribe_tokens ut WHERE ut.token = NEW.unsubscribe_token;
    IF token_address IS DISTINCT FROM NEW.recipient THEN
        RAISE EXCEPTION 'outreach compliance: unsubscribe token was issued for a different address than %',
            NEW.recipient USING ERRCODE = '23514';
    END IF;
    IF position(NEW.unsubscribe_token::text IN NEW.rendered_body) = 0 THEN
        RAISE EXCEPTION 'outreach compliance: the body being sent to % does not contain its unsubscribe link',
            NEW.recipient USING ERRCODE = '23514';
    END IF;

    -- (c) The subject row must still be in the state that authorised sending, and the address must
    --     still be the one that state was reached for.
    IF NEW.channel = 'match_outreach' THEN
        SELECT mo.match_status, normalize_email(c.contact_email), c.id
          INTO subject_state, expected_recipient, linked_contractor
          FROM matched_opportunities mo
          JOIN contractors c ON c.id = mo.contractor_id
         WHERE mo.id = NEW.subject_id;

        IF subject_state IS NULL THEN
            RAISE EXCEPTION 'delivery: no match % to send', NEW.subject_id USING ERRCODE = '23503';
        END IF;
        IF subject_state <> 'outreach_queued' THEN
            RAISE EXCEPTION 'delivery: match % is %, not outreach_queued; only a queued match may be sent',
                NEW.subject_id, subject_state USING ERRCODE = '23514';
        END IF;
        IF NOT outreach_consent_satisfied(linked_contractor) THEN
            RAISE EXCEPTION 'consent: no active consent basis on file for %, whose country requires one',
                NEW.recipient USING ERRCODE = '23514';
        END IF;
        IF linked_contractor IS NOT NULL AND NOT contractor_screening_ok(linked_contractor) THEN
            RAISE EXCEPTION 'sanctions screening: % has no current clear screening result', NEW.recipient
                USING ERRCODE = '23514';
        END IF;

    ELSIF NEW.channel = 'requirement_intimation' THEN
        SELECT i.status, cp.id, cp.contractor_id
          INTO subject_state, counterparty, linked_contractor
          FROM requirement_intimations i
          JOIN requirement_matches m ON m.id = i.match_id
          JOIN counterparties cp ON cp.id = m.counterparty_id
         WHERE i.id = NEW.subject_id;

        IF subject_state IS NULL THEN
            RAISE EXCEPTION 'delivery: no intimation % to send', NEW.subject_id USING ERRCODE = '23503';
        END IF;
        IF subject_state <> 'approved' THEN
            RAISE EXCEPTION 'delivery: intimation % is %, not approved; a draft is not permission to send',
                NEW.subject_id, subject_state USING ERRCODE = '23514';
        END IF;
        expected_recipient := counterparty_recipient(counterparty);
        IF NOT counterparty_consent_satisfied(counterparty) THEN
            RAISE EXCEPTION 'consent: no active consent basis on file for %, whose country requires one',
                NEW.recipient USING ERRCODE = '23514';
        END IF;
        IF linked_contractor IS NOT NULL AND NOT contractor_screening_ok(linked_contractor) THEN
            RAISE EXCEPTION 'sanctions screening: % has no current clear screening result', NEW.recipient
                USING ERRCODE = '23514';
        END IF;
    END IF;

    IF expected_recipient IS NULL THEN
        RAISE EXCEPTION 'delivery: % has no contact address on file, so there is nowhere to send',
            NEW.subject_id USING ERRCODE = '23514';
    END IF;
    IF expected_recipient IS DISTINCT FROM NEW.recipient THEN
        RAISE EXCEPTION 'delivery: % is addressed to % but the record now says %; re-compose it',
            NEW.subject_id, NEW.recipient, expected_recipient USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_email_deliveries_compliance
    BEFORE INSERT ON email_deliveries
    FOR EACH ROW EXECUTE FUNCTION enforce_delivery_compliance();

/**
 * A settled delivery is history. Re-opening one, re-pointing it at another recipient or rewriting
 * what it says it sent would make the ledger useless as evidence of what went out.
 */
CREATE FUNCTION protect_settled_deliveries() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'email_deliveries is append-only: delivery % cannot be deleted', OLD.id
            USING ERRCODE = '23514';
    END IF;
    IF OLD.status <> 'sending' THEN
        RAISE EXCEPTION 'delivery % is already %; a settled delivery cannot be changed', OLD.id, OLD.status
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

-- Every column is listed, the result columns included: settling writes `provider_message_id`,
-- `error` and `completed_at`, and leaving those out would let a settled delivery's result be
-- rewritten without touching `status` — which is exactly the edit that would make the ledger lie.
CREATE TRIGGER trg_email_deliveries_append_only
    BEFORE UPDATE OF channel, subject_id, recipient, unsubscribe_token, subject, rendered_body,
                     provider, idempotency_key, status, started_at, attempted_by,
                     provider_message_id, error, completed_at
        OR DELETE ON email_deliveries
    FOR EACH ROW EXECUTE FUNCTION protect_settled_deliveries();

-- -----------------------------------------------------------------------------
-- 5. Suppression reaches approved intimations too.
--
-- 0006 already pulls back queued matches when an address is suppressed. An approved intimation is
-- the same kind of pending obligation and was not covered, because nothing could send one. It is
-- withheld rather than deleted: the approval happened, and the record should say why it did not
-- result in a message.
-- -----------------------------------------------------------------------------
CREATE FUNCTION withhold_suppressed_intimations() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE requirement_intimations i
       SET status = 'withheld',
           withheld_reason = 'Recipient was added to the suppression list (' || NEW.reason || ') before sending'
      FROM requirement_matches m
      JOIN counterparties cp ON cp.id = m.counterparty_id
     WHERE i.match_id = m.id
       AND i.status IN ('drafted', 'approved')
       AND counterparty_recipient(cp.id) = NEW.email_normalized;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_email_suppressions_withhold_intimations
    AFTER INSERT ON email_suppressions
    FOR EACH ROW EXECUTE FUNCTION withhold_suppressed_intimations();

COMMENT ON TABLE email_deliveries IS
    'One row per outbound message, written before the provider is called and settled after. The '
    'compliance gate runs on insert, so copy composed days ago cannot outrun an unsubscribe that '
    'arrived since.';
