-- =============================================================================
-- 0028_approval_reason.sql — an approval may say why
--
-- Withholding has always needed a reason; approving recorded only who. That made "approved" a label
-- that could never be learned from (see human_decisions, 0027): a decision with no reason cannot
-- tell a model, or a later reviewer, what to repeat.
--
-- Additive. The reason is optional: not every approval has something to explain, and forcing text
-- would produce "ok" in the column, which is worse than nothing. A blank reason is stored as NULL,
-- never as an empty string, so "no reason given" has exactly one representation. Existing rows are
-- untouched and remain NULL.
-- =============================================================================

ALTER TABLE requirement_intimations ADD COLUMN approval_reason TEXT;

ALTER TABLE requirement_intimations
    ADD CONSTRAINT intimation_approval_reason_meaningful
    CHECK (approval_reason IS NULL OR (length(btrim(approval_reason)) > 0 AND status IN ('approved', 'sent')));

COMMENT ON COLUMN requirement_intimations.approval_reason IS
    'Why a person approved it. Optional; NULL (never an empty string) means none was given.';

-- Same columns and types as 0027, so the view can be replaced in place.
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
     WHERE i.status IN ('approved', 'sent', 'withheld');
