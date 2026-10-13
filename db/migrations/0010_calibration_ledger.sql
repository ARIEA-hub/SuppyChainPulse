-- =============================================================================
-- 0010_calibration_ledger.sql — every threshold sweep recorded, approval deliberate
--
-- VECTOR_MATCH_THRESHOLD is the single number that decides who gets contacted, and it is only
-- meaningful for the embedding model and composition it was fitted on. Two problems follow from
-- keeping it in an environment variable alone:
--
--   * a sweep's result lives in a console log and a JSON file, so "why was 0.78 chosen, and on what
--     data" is unanswerable six months later; and
--   * `matched_opportunities` persists the tier a match was given but not the threshold that gave it,
--     so historical rows cannot be explained after the value changes.
--
-- This ledger fixes both without making the threshold self-adjusting. A sweep writes a `proposed`
-- row; a human promotes it with `approve_calibration`, which supersedes the previous active row for
-- that embedding space. Matches record which calibration was in force. Measurements are immutable:
-- only the status fields may change, and nothing may be deleted.
--
-- Deliberately NOT here: any mechanism that promotes a calibration automatically. An unsupervised
-- loop that moves the matching threshold from production outcomes has nothing outside itself to
-- check against, and the golden dataset it would be judged on is human judgement that does not
-- update itself.
-- =============================================================================

CREATE TABLE pipeline_calibrations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),

    -- The embedding space the sweep was run in. A calibration is valid for this space and no other.
    embedding_model TEXT NOT NULL,
    embedding_canonical_weight NUMERIC(4, 3) NOT NULL CHECK (embedding_canonical_weight > 0.5 AND embedding_canonical_weight <= 1),

    -- What was measured.
    pairs INT NOT NULL CHECK (pairs > 0),
    hard_pairs INT NOT NULL DEFAULT 0 CHECK (hard_pairs >= 0),
    configured_threshold NUMERIC(5, 4) NOT NULL CHECK (configured_threshold >= -1 AND configured_threshold <= 1),
    configured_f1 NUMERIC(5, 4) NOT NULL CHECK (configured_f1 >= 0 AND configured_f1 <= 1),
    configured_precision NUMERIC(5, 4) NOT NULL CHECK (configured_precision >= 0 AND configured_precision <= 1),
    configured_recall NUMERIC(5, 4) NOT NULL CHECK (configured_recall >= 0 AND configured_recall <= 1),
    optimum_threshold NUMERIC(5, 4) NOT NULL CHECK (optimum_threshold >= -1 AND optimum_threshold <= 1),
    optimum_f1 NUMERIC(5, 4) NOT NULL CHECK (optimum_f1 >= 0 AND optimum_f1 <= 1),
    /** The band in which every cutoff scores the same, maximal F1. */
    optimum_lower_exclusive NUMERIC(5, 4) NOT NULL,
    optimum_upper_inclusive NUMERIC(5, 4) NOT NULL,
    verdict VARCHAR(12) NOT NULL CHECK (verdict IN ('keep', 'recalibrate')),
    /** The full report as the runner produced it, including every pair's score. */
    report JSONB NOT NULL,

    -- Lifecycle.
    status VARCHAR(12) NOT NULL DEFAULT 'proposed'
        CHECK (status IN ('proposed', 'approved', 'rejected')),
    approved_by TEXT,
    approved_at TIMESTAMP WITH TIME ZONE,
    /** Set when a later approval replaces this one. */
    superseded_at TIMESTAMP WITH TIME ZONE,
    note TEXT,

    CONSTRAINT calibration_band_ordered CHECK (optimum_upper_inclusive >= optimum_lower_exclusive),
    -- An approval must say who made it; a proposal must not pretend to have one.
    CONSTRAINT calibration_approval_attributed
        CHECK ((status = 'approved') = (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
    CONSTRAINT calibration_superseded_only_when_approved
        CHECK (superseded_at IS NULL OR status = 'approved')
);

-- One calibration in force per embedding space.
CREATE UNIQUE INDEX idx_calibration_active_per_space
    ON pipeline_calibrations (embedding_model, embedding_canonical_weight)
    WHERE status = 'approved' AND superseded_at IS NULL;

CREATE INDEX idx_calibration_recent ON pipeline_calibrations (created_at DESC);

COMMENT ON TABLE pipeline_calibrations IS
    'Immutable record of each threshold sweep. Measurements never change; only status, approved_by, '
    'approved_at, superseded_at and note may be updated, and no row may be deleted.';

-- -----------------------------------------------------------------------------
-- Immutability of the measurement, not of the decision.
-- -----------------------------------------------------------------------------
CREATE FUNCTION enforce_calibration_immutability() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
            'pipeline_calibrations is an audit ledger: calibration % cannot be deleted. Reject it instead.',
            OLD.id USING ERRCODE = '23514';
    END IF;

    IF ROW (NEW.embedding_model, NEW.embedding_canonical_weight, NEW.pairs, NEW.hard_pairs,
            NEW.configured_threshold, NEW.configured_f1, NEW.configured_precision, NEW.configured_recall,
            NEW.optimum_threshold, NEW.optimum_f1, NEW.optimum_lower_exclusive, NEW.optimum_upper_inclusive,
            NEW.verdict, NEW.report, NEW.created_at)
       IS DISTINCT FROM
       ROW (OLD.embedding_model, OLD.embedding_canonical_weight, OLD.pairs, OLD.hard_pairs,
            OLD.configured_threshold, OLD.configured_f1, OLD.configured_precision, OLD.configured_recall,
            OLD.optimum_threshold, OLD.optimum_f1, OLD.optimum_lower_exclusive, OLD.optimum_upper_inclusive,
            OLD.verdict, OLD.report, OLD.created_at)
    THEN
        RAISE EXCEPTION
            'calibration % is immutable: a measurement cannot be edited after the fact. Record a new sweep.',
            OLD.id USING ERRCODE = '23514';
    END IF;

    -- A decision is made once. Re-approving or un-rejecting would erase why the current value is current.
    IF OLD.status <> 'proposed' AND NEW.status <> OLD.status THEN
        RAISE EXCEPTION 'calibration % is already %; its decision cannot be changed', OLD.id, OLD.status
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_calibrations_immutable
    BEFORE UPDATE OR DELETE ON pipeline_calibrations
    FOR EACH ROW EXECUTE FUNCTION enforce_calibration_immutability();

-- -----------------------------------------------------------------------------
-- Approval: one deliberate act, which supersedes the previous active calibration.
-- -----------------------------------------------------------------------------
CREATE FUNCTION approve_calibration(calibration UUID, approver TEXT, approval_note TEXT DEFAULT NULL)
RETURNS pipeline_calibrations LANGUAGE plpgsql AS $$
DECLARE
    target pipeline_calibrations;
BEGIN
    IF approver IS NULL OR length(btrim(approver)) = 0 THEN
        RAISE EXCEPTION 'an approver must be named: a threshold change is an accountable decision'
            USING ERRCODE = '23514';
    END IF;

    SELECT * INTO target FROM pipeline_calibrations WHERE id = calibration FOR UPDATE;
    IF target.id IS NULL THEN
        RAISE EXCEPTION 'calibration % does not exist', calibration USING ERRCODE = '23503';
    END IF;
    IF target.status <> 'proposed' THEN
        RAISE EXCEPTION 'calibration % is already %', calibration, target.status USING ERRCODE = '23514';
    END IF;

    UPDATE pipeline_calibrations
       SET superseded_at = clock_timestamp()
     WHERE embedding_model = target.embedding_model
       AND embedding_canonical_weight = target.embedding_canonical_weight
       AND status = 'approved'
       AND superseded_at IS NULL;

    UPDATE pipeline_calibrations
       SET status = 'approved', approved_by = approver, approved_at = clock_timestamp(),
           note = coalesce(approval_note, note)
     WHERE id = calibration
    RETURNING * INTO target;

    RETURN target;
END;
$$;

CREATE FUNCTION reject_calibration(calibration UUID, rejector TEXT, rejection_note TEXT DEFAULT NULL)
RETURNS pipeline_calibrations LANGUAGE plpgsql AS $$
DECLARE
    target pipeline_calibrations;
BEGIN
    UPDATE pipeline_calibrations
       SET status = 'rejected', note = coalesce(rejection_note, note)
     WHERE id = calibration AND status = 'proposed'
    RETURNING * INTO target;
    IF target.id IS NULL THEN
        RAISE EXCEPTION 'calibration % does not exist or is no longer proposed', calibration USING ERRCODE = '23514';
    END IF;
    -- Recorded in the note so a rejection is attributable too.
    UPDATE pipeline_calibrations
       SET note = concat_ws(' ', target.note, format('[rejected by %s]', rejector))
     WHERE id = calibration
    RETURNING * INTO target;
    RETURN target;
END;
$$;

/** The calibration in force for an embedding space, or no row when none has been approved. */
CREATE FUNCTION active_calibration(model TEXT, weight NUMERIC)
RETURNS pipeline_calibrations LANGUAGE sql STABLE AS $$
    SELECT *
      FROM pipeline_calibrations
     WHERE embedding_model = model
       AND embedding_canonical_weight = weight
       AND status = 'approved'
       AND superseded_at IS NULL
     LIMIT 1
$$;

-- -----------------------------------------------------------------------------
-- Matches point back at the calibration that scored them.
-- -----------------------------------------------------------------------------
ALTER TABLE matched_opportunities
    ADD COLUMN calibration_id UUID REFERENCES pipeline_calibrations(id) ON DELETE RESTRICT;

CREATE INDEX idx_matches_calibration ON matched_opportunities (calibration_id)
    WHERE calibration_id IS NOT NULL;

COMMENT ON COLUMN matched_opportunities.calibration_id IS
    'The approved calibration in force when this match was scored. NULL for rows written before a '
    'calibration was ever approved, which is itself the honest answer: the threshold was unvalidated.';
