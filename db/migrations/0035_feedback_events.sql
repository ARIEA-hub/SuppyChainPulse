-- =============================================================================
-- 0035_feedback_events.sql — a record that a complaint or bounce was reported, kept apart from
-- the suppression list
--
-- `email_suppressions` holds one row per address and its reason can never change (that is what
-- makes an opt-out permanent). So when an address was already suppressed for one reason, a later
-- complaint was dropped by `ON CONFLICT DO NOTHING`, and the complaint rate — the figure that tells
-- us to stop sending — undercounted it. The address was safe; the health number was wrong.
--
-- This table records the fact that the provider reported it, once per address and kind, without
-- touching the suppression list or its rules. Additive: nothing is changed or removed.
--
-- Back-filled only from what is already known for certain: suppressions whose reason is a complaint
-- or a hard bounce, dated by when they were suppressed. Earlier complaints that were dropped were
-- never recorded anywhere and cannot be recovered; the rate for that period stays an undercount.
-- =============================================================================

CREATE TABLE feedback_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email_normalized TEXT NOT NULL
        CHECK (email_normalized = normalize_email(email_normalized) AND email_normalized LIKE '%_@_%'),
    kind VARCHAR(12) NOT NULL CHECK (kind IN ('complaint', 'hard_bounce')),
    source VARCHAR(50) NOT NULL,
    detail TEXT,
    received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    -- One per address and kind: a replayed webhook changes nothing.
    UNIQUE (email_normalized, kind)
);

COMMENT ON TABLE feedback_events IS
    'Provider-reported complaints and hard bounces, one per address and kind. Append-only. The '
    'complaint rate counts from here, because the suppression list keeps only the first reason.';

CREATE FUNCTION protect_feedback_events() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'feedback_events is append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER feedback_events_protect
    BEFORE UPDATE OR DELETE ON feedback_events
    FOR EACH ROW EXECUTE FUNCTION protect_feedback_events();

INSERT INTO feedback_events (email_normalized, kind, source, detail, received_at)
SELECT email_normalized, reason, source, note, suppressed_at
  FROM email_suppressions
 WHERE reason IN ('complaint', 'hard_bounce')
ON CONFLICT DO NOTHING;
