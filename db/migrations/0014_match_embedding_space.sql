-- =============================================================================
-- 0014_match_embedding_space.sql — a match records the space it was scored in
--
-- Found during the 13 Oct consolidation audit: after re-embedding every vector into
-- text-embedding-3-small, a match scored 0.900 in the old synthetic space was still sitting in
-- `matched_opportunities`, labelled `high_priority`, with no calibration stamp and nothing marking
-- it as obsolete. A dashboard would have shown it beside today's matches as though the two numbers
-- meant the same thing. They do not: a cosine similarity is only comparable within one embedding
-- space, which is the rule the matcher already enforces everywhere EXCEPT on rows it wrote earlier.
--
-- Contractors and signals carry `embedding_model` and `embedding_canonical_weight` (0004); matches
-- did not. This adds them, so every score can be read back with the space that produced it.
--
-- Why not delete stale rows instead: `match_tier` is persisted precisely so history is not
-- rewritten, and a match that was acted on really did happen. The honest treatment is to mark it,
-- not to erase it, exactly as a NULL `calibration_id` honestly means "the threshold was unvalidated".
--
-- NULL means "written before this migration", which is itself the truthful answer: unknown space,
-- therefore not comparable. The application treats NULL as stale.
-- =============================================================================

ALTER TABLE matched_opportunities
    ADD COLUMN embedding_model TEXT,
    ADD COLUMN embedding_canonical_weight NUMERIC(4, 3);

ALTER TABLE matched_opportunities
    ADD CONSTRAINT match_space_complete
        CHECK ((embedding_model IS NULL) = (embedding_canonical_weight IS NULL));

ALTER TABLE matched_opportunities
    ADD CONSTRAINT match_space_weight_range
        CHECK (embedding_canonical_weight IS NULL
               OR (embedding_canonical_weight > 0.5 AND embedding_canonical_weight <= 1));

CREATE INDEX idx_matches_embedding_space
    ON matched_opportunities (embedding_model, embedding_canonical_weight);

COMMENT ON COLUMN matched_opportunities.embedding_model IS
    'The embedding space this row was scored in. NULL means it predates 0014: unknown space, so the '
    'score is not comparable with current ones. Scores only mean anything within one space.';

/**
 * Matches whose score came from a space other than the one given — including rows that predate
 * 0014. An operator view answers "which of these numbers can I still trust" in one query.
 */
CREATE FUNCTION matches_outside_space(model TEXT, weight NUMERIC)
RETURNS TABLE (
    match_id UUID,
    signal_id UUID,
    contractor_id UUID,
    vector_cosine_score NUMERIC,
    match_tier VARCHAR,
    match_status VARCHAR,
    scored_model TEXT,
    scored_weight NUMERIC
) LANGUAGE sql STABLE AS $$
    SELECT m.id, m.signal_id, m.contractor_id, m.vector_cosine_score, m.match_tier, m.match_status,
           m.embedding_model, m.embedding_canonical_weight
      FROM matched_opportunities m
     WHERE m.embedding_model IS DISTINCT FROM model
        OR m.embedding_canonical_weight IS DISTINCT FROM weight
     ORDER BY m.vector_cosine_score DESC, m.id
$$;
