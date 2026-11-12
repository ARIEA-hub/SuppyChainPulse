-- =============================================================================
-- 0029_approval_overrides.sql — approving despite a conflict leaves a record
--
-- An intimation cannot be approved while a claim in its text contradicts our own records (checked
-- live in decideIntimation). An approver may override, but only by writing a reason, and the override
-- is kept: who, when, why, and which claim, with what the draft said and what the record said.
--
-- One row per overridden claim. Append-only: the point of recording an override is that it cannot be
-- tidied away afterwards. Deliberately no foreign key to requirement_intimations: like claim_checks
-- (0026), the record must outlive the draft, and an append-only table behind a cascading key refuses
-- the very deletion that erasure needs (the lesson of 0013).
-- =============================================================================

CREATE TABLE approval_overrides (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    intimation_id UUID NOT NULL,
    claim_key VARCHAR(40) NOT NULL CHECK (claim_key ~ '^[a-z][a-z0-9_]*$'),
    claim_text TEXT NOT NULL,
    claimed_value TEXT,
    found_value TEXT,
    detail TEXT,
    reason TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
    overridden_by TEXT NOT NULL CHECK (length(btrim(overridden_by)) > 0),
    overridden_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_approval_overrides_intimation ON approval_overrides (intimation_id, overridden_at DESC);

CREATE FUNCTION protect_approval_overrides() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'approval_overrides is append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER approval_overrides_protect
    BEFORE UPDATE OR DELETE ON approval_overrides
    FOR EACH ROW EXECUTE FUNCTION protect_approval_overrides();

COMMENT ON TABLE approval_overrides IS
    'Approvals made despite a conflicting claim: who, when, why and which claim. Append-only.';
