-- =============================================================================
-- 0027_learning_loop.sql — learning from mistakes, and from human decisions
--
-- Two things, both additive.
--
-- 1. `mistake_log`: a mistake is only learned from once it has a *reason* (why it happened, not what
--    broke), a *countermeasure* (what changed so it cannot recur the same way) and a *guard* (the
--    test or check that fails if it does). Fixing the instance is not learning. An entry may be
--    opened without a guard, but it is then 'open' and stays visible as unfinished; closing it means
--    naming the guard. Entries are never deleted.
--
-- 2. `human_decisions`: a view over decisions people already make and record with reasons (candidate
--    review, intimation approval). It adds no new capture path. It exists so any future
--    personalisation reads from one place that can enforce one rule: **only a human decision is a
--    label**. A rule promoted by the automatic gates is the system's own output; learning from it
--    would teach the system its own errors with growing confidence.
-- =============================================================================

CREATE TABLE mistake_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    area VARCHAR(30) NOT NULL CHECK (area ~ '^[a-z][a-z0-9_]*$'),
    what_happened TEXT NOT NULL CHECK (btrim(what_happened) <> ''),
    reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
    countermeasure TEXT NOT NULL CHECK (btrim(countermeasure) <> ''),
    /** The test or check that fails if this recurs. NULL while the entry is open. */
    guard TEXT,
    status VARCHAR(8) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'guarded')),
    recorded_by TEXT NOT NULL CHECK (btrim(recorded_by) <> ''),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    guarded_at TIMESTAMPTZ,
    CONSTRAINT mistake_guard_matches_status CHECK (
        (status = 'open' AND guard IS NULL AND guarded_at IS NULL)
        OR (status = 'guarded' AND guard IS NOT NULL AND btrim(guard) <> '' AND guarded_at IS NOT NULL)
    )
);

CREATE INDEX idx_mistake_log_status ON mistake_log (status, recorded_at DESC);

CREATE FUNCTION protect_mistake_log() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'mistake_log entries are never deleted';
    END IF;
    -- The only change allowed is closing an open entry by naming its guard.
    IF OLD.status <> 'open' THEN
        RAISE EXCEPTION 'a guarded mistake_log entry is final';
    END IF;
    IF NEW.id <> OLD.id OR NEW.area <> OLD.area OR NEW.what_happened <> OLD.what_happened
       OR NEW.reason <> OLD.reason OR NEW.countermeasure <> OLD.countermeasure
       OR NEW.recorded_by <> OLD.recorded_by OR NEW.recorded_at <> OLD.recorded_at THEN
        RAISE EXCEPTION 'only the guard may be added to a mistake_log entry';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER mistake_log_protect
    BEFORE UPDATE OR DELETE ON mistake_log
    FOR EACH ROW EXECUTE FUNCTION protect_mistake_log();

COMMENT ON TABLE mistake_log IS
    'Mistakes with their reason, countermeasure and guard. Open until a guard is named; never deleted.';

-- -----------------------------------------------------------------------------
-- Human decisions, from where they are already recorded.
-- -----------------------------------------------------------------------------
CREATE VIEW human_decisions AS
    SELECT 'candidate_review'::text AS decision_kind,
           c.id AS subject_id,
           c.status::text AS label,
           c.dismissed_reason AS reason,
           c.reviewed_at AS decided_at,
           -- A candidate the automatic gates promoted was decided by the system, not a person.
           coalesce(c.promoted_automatically, false) AS automated
      FROM policy_candidates c
     WHERE c.status IN ('promoted', 'dismissed')
    UNION ALL
    SELECT 'intimation_decision'::text,
           i.id,
           CASE WHEN i.status IN ('approved', 'sent') THEN 'approved' ELSE 'withheld' END,
           i.withheld_reason,
           -- Approval time is not stored today; the column is NULL rather than invented.
           NULL::timestamptz,
           false
      FROM requirement_intimations i
     WHERE i.status IN ('approved', 'sent', 'withheld');

COMMENT ON VIEW human_decisions IS
    'Decisions people recorded, in one shape. `automated` rows are the system''s own output and are not labels.';
