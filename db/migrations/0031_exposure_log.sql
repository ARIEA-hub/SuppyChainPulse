-- =============================================================================
-- 0031_exposure_log.sql — what a reviewer was shown, in what order, and why (collection only)
--
-- Rule 2 of docs/decisions/0001: log exposure from the start. A ranking can only be evaluated offline
-- if what was SHOWN is known, because a person cannot decide on what they never saw; without this, a
-- later model would learn "unseen means unwanted". Also records the ranker and, where an item was
-- chosen by exploration, the probability it was chosen with, so selection bias can be corrected.
--
-- Append-only. No foreign key on item_id: the record of what was shown must outlive the item.
-- Nothing writes to this yet: wiring it into the review screens touches existing files and waits for
-- permission. The table and `lib/collect/exposure.ts` are what that wiring will call.
-- =============================================================================

CREATE TABLE exposure_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    shown_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    surface VARCHAR(30) NOT NULL CHECK (surface ~ '^[a-z][a-z0-9_]*$'),
    item_type VARCHAR(30) NOT NULL CHECK (item_type ~ '^[a-z][a-z0-9_]*$'),
    item_id UUID NOT NULL,
    /** Who saw it: an operator name, or 'system' for an automated consumer. */
    viewer TEXT NOT NULL CHECK (length(btrim(viewer)) > 0),
    rank_position INT NOT NULL CHECK (rank_position >= 1),
    list_size INT NOT NULL,
    /** Why it ranked there, as one sentence a reviewer could check. */
    rank_basis TEXT NOT NULL CHECK (length(btrim(rank_basis)) > 0),
    ranker_version VARCHAR(40) NOT NULL CHECK (length(btrim(ranker_version)) > 0),
    /** Set only when an item was picked by exploration; NULL means ordered deterministically. */
    selection_probability NUMERIC(6, 5)
        CHECK (selection_probability IS NULL OR (selection_probability > 0 AND selection_probability <= 1)),
    CONSTRAINT exposure_position_within_list CHECK (list_size >= rank_position)
);

CREATE INDEX idx_exposure_item ON exposure_log (item_type, item_id, shown_at DESC);
CREATE INDEX idx_exposure_shown ON exposure_log (shown_at DESC);

CREATE FUNCTION protect_exposure_log() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'exposure_log is append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER exposure_log_protect
    BEFORE UPDATE OR DELETE ON exposure_log
    FOR EACH ROW EXECUTE FUNCTION protect_exposure_log();

COMMENT ON TABLE exposure_log IS
    'What was shown to whom, in what position, ranked by what and why. Append-only. Collection only.';
