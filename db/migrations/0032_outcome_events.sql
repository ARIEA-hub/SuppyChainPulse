-- =============================================================================
-- 0032_outcome_events.sql — what happened after (collection only)
--
-- Outcomes (docs/PEAS.md O2 to O6) are what happens in the world after the system shows or sends
-- something. Three rules from the PEAS note are made structural, not left to discipline:
--
--   1. A MISSING outcome is "unknown", never "no": there is no 'none' value. No row means unknown.
--   2. NO CREDIT UNLESS THE COMPANY CONFIRMS: a result the platform could be said to have caused
--      (shortage avoided, lead time met) can only be recorded as confirmed by the company.
--   3. A RELEVANCE VERDICT is a label for personalisation, so it is attached to a rule, carries an
--      optional reason, and feeds the same `human_decisions` view as every other human label
--      (so the label rule, "a human decision with a written reason", applies to it unchanged).
--
-- Append-only. A mistaken entry is corrected by a new row that supersedes it, so the history of what
-- was believed stays. No foreign key on subject_id: the record outlives its subject.
-- =============================================================================

CREATE TABLE outcome_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subject_type VARCHAR(20) NOT NULL CHECK (subject_type IN ('intimation', 'policy_candidate', 'policy', 'requirement')),
    subject_id UUID NOT NULL,
    outcome VARCHAR(40) NOT NULL CHECK (outcome IN (
        'reply_positive', 'reply_negative', 'reply_neutral',
        'supplier_confirmed_capability', 'supplier_quoted', 'supplier_took_order',
        'shortage_avoided', 'lead_time_met',
        'advice_found_wrong',
        'relevant', 'not_relevant'
    )),
    reason TEXT CHECK (reason IS NULL OR length(btrim(reason)) > 0),
    /** When it happened, if different from when it was recorded. */
    occurred_on DATE,
    recorded_by TEXT NOT NULL CHECK (length(btrim(recorded_by)) > 0),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    source VARCHAR(10) NOT NULL DEFAULT 'person' CHECK (source IN ('person', 'automatic')),
    company_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
    supersedes_id UUID REFERENCES outcome_events (id),

    CONSTRAINT outcome_credit_needs_company CHECK (
        outcome NOT IN ('shortage_avoided', 'lead_time_met') OR company_confirmed
    ),
    CONSTRAINT outcome_relevance_is_about_a_rule CHECK (
        outcome NOT IN ('relevant', 'not_relevant') OR subject_type IN ('policy_candidate', 'policy')
    )
);

CREATE INDEX idx_outcome_subject ON outcome_events (subject_type, subject_id, recorded_at DESC);

CREATE FUNCTION protect_outcome_events() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'outcome_events is append-only: record a superseding event instead (% refused)', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER outcome_events_protect
    BEFORE UPDATE OR DELETE ON outcome_events
    FOR EACH ROW EXECUTE FUNCTION protect_outcome_events();

COMMENT ON TABLE outcome_events IS
    'What happened after something was shown or sent. Missing = unknown, never no. Append-only.';

-- Relevance verdicts join the one place human labels are read from. Same columns as 0028.
CREATE OR REPLACE VIEW human_decisions AS
    SELECT 'candidate_review'::text AS decision_kind,
           c.id AS subject_id,
           c.status::text AS label,
           c.dismissed_reason AS reason,
           c.reviewed_at AS decided_at,
           coalesce(c.promoted_automatically, false) AS automated
      FROM policy_candidates c
     WHERE c.status IN ('promoted', 'dismissed')
    UNION ALL
    SELECT 'intimation_decision'::text,
           i.id,
           CASE WHEN i.status IN ('approved', 'sent') THEN 'approved' ELSE 'withheld' END,
           CASE WHEN i.status IN ('approved', 'sent') THEN i.approval_reason ELSE i.withheld_reason END,
           NULL::timestamptz,
           false
      FROM requirement_intimations i
     WHERE i.status IN ('approved', 'sent', 'withheld')
    UNION ALL
    SELECT 'relevance_verdict'::text,
           o.subject_id,
           o.outcome::text,
           o.reason,
           o.recorded_at,
           (o.source = 'automatic')
      FROM outcome_events o
     WHERE o.outcome IN ('relevant', 'not_relevant')
       AND NOT EXISTS (SELECT 1 FROM outcome_events newer WHERE newer.supersedes_id = o.id);
