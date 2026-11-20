-- =============================================================================
-- 0033_first_seen.sql — when did we first see a source item? (collection only)
--
-- Latency (docs/PEAS.md P3: publication to a person seeing it) cannot be measured from
-- `retrieved_at`, because a re-poll refreshes that column; it records the LAST retrieval, not the
-- first. `first_seen_at` is set once, when the candidate is first written, and cannot be changed.
--
-- Additive: one nullable column, a default for new rows, and a trigger that keeps the first value.
-- Existing rows stay NULL = unknown. They are NOT back-filled from retrieved_at, because that would
-- state a first-seen time we do not know.
-- =============================================================================

ALTER TABLE policy_candidates ADD COLUMN first_seen_at TIMESTAMPTZ;
ALTER TABLE policy_candidates ALTER COLUMN first_seen_at SET DEFAULT clock_timestamp();

CREATE FUNCTION keep_first_seen() RETURNS trigger AS $$
BEGIN
    -- Once set, it stays: an upsert that re-polls the item must not move it.
    IF OLD.first_seen_at IS NOT NULL THEN
        NEW.first_seen_at := OLD.first_seen_at;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER policy_candidates_keep_first_seen
    BEFORE UPDATE ON policy_candidates
    FOR EACH ROW EXECUTE FUNCTION keep_first_seen();

-- Whole days from the publication date to the day we first saw it. Only where first-seen is known.
CREATE VIEW policy_candidate_latency AS
    SELECT id, source_code, published_on, first_seen_at,
           (first_seen_at AT TIME ZONE 'UTC')::date - published_on AS days_to_first_seen
      FROM policy_candidates
     WHERE first_seen_at IS NOT NULL;

COMMENT ON COLUMN policy_candidates.first_seen_at IS
    'When this item was first written. Never changes once set. NULL = unknown (rows before 0033).';
