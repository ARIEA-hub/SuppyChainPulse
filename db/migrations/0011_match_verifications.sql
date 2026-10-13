-- =============================================================================
-- 0011_match_verifications.sql — results of the secondary-niche verification pass
--
-- Spec §3.1 splits actionable matches in two: at or above the high threshold a match is dispatched,
-- and in the band below it (0.78-0.82 as configured) it is "Secondary Niche", parked as `detected`
-- until something confirms the contractor really does the work. That confirmation step was never
-- built, so those rows have simply accumulated.
--
-- This table holds its output. Three properties it is shaped for:
--
--   1. `match_tier` is NOT rewritten. 0001 persists the tier so a later threshold change cannot
--      silently re-label history; a verification is a separate, later judgement about the same row,
--      so it lives beside it rather than overwriting it.
--   2. One verification per model run, kept. A re-run with a better prompt or a newer model is a new
--      row, and the disagreement between them is visible instead of lost.
--   3. Verification does not itself send anything. A `qualified` verdict makes a row eligible for the
--      normal outreach path, which still has to pass screening, consent, suppression and the footer
--      invariants. Nothing here is a bypass.
-- =============================================================================

CREATE TABLE match_verifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    match_id UUID NOT NULL REFERENCES matched_opportunities(id) ON DELETE CASCADE,

    verdict VARCHAR(16) NOT NULL CHECK (verdict IN ('qualified', 'not_qualified', 'uncertain')),
    /** The model's stated confidence, kept for calibration of the verifier itself. */
    confidence NUMERIC(4, 3) CHECK (confidence >= 0 AND confidence <= 1),
    /** Why, in the model's words: what a reviewer reads before trusting the verdict. */
    rationale TEXT NOT NULL CHECK (length(btrim(rationale)) > 0),

    model TEXT NOT NULL,
    /** The Message Batch this came back in, so a result can be traced to its submission. */
    batch_id TEXT,
    /** Our own per-request id inside that batch: the match id, by construction. */
    custom_id TEXT,

    /** Tokens as reported by the API, for cost accounting of the verification pass. */
    input_tokens INT CHECK (input_tokens >= 0),
    output_tokens INT CHECK (output_tokens >= 0),

    verified_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    /** 'batch' for the automated pass, or a person for a manual override. */
    decided_by TEXT NOT NULL DEFAULT 'batch'
);

CREATE INDEX idx_match_verifications_match ON match_verifications (match_id, verified_at DESC);
CREATE UNIQUE INDEX idx_match_verifications_batch_request
    ON match_verifications (batch_id, custom_id) WHERE batch_id IS NOT NULL;

COMMENT ON TABLE match_verifications IS
    'Secondary-niche verification outcomes. Append-only in practice: a re-run adds a row rather than '
    'replacing one, so two models disagreeing stays visible.';

CREATE FUNCTION reject_verification_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION
        'match_verifications is append-only: verification % records what a model concluded at a point '
        'in time. Add a new verification instead.', OLD.id
        USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER trg_match_verifications_append_only
    BEFORE UPDATE OR DELETE ON match_verifications
    FOR EACH ROW EXECUTE FUNCTION reject_verification_mutation();

/** The newest verdict per match, with the match's own state beside it. */
CREATE VIEW match_latest_verification AS
SELECT DISTINCT ON (v.match_id)
       v.match_id,
       v.id AS verification_id,
       v.verdict,
       v.confidence,
       v.rationale,
       v.model,
       v.verified_at,
       m.signal_id,
       m.contractor_id,
       m.match_tier,
       m.match_status
  FROM match_verifications v
  JOIN matched_opportunities m ON m.id = v.match_id
 ORDER BY v.match_id, v.verified_at DESC, v.id;

/**
 * Secondary-niche matches still waiting on a verdict: what the verification worker claims.
 * Excludes rows already past 'detected' and rows that have a verdict from the current model.
 */
CREATE FUNCTION pending_secondary_verifications(verifier_model TEXT, batch_limit INT DEFAULT 200)
RETURNS TABLE (
    match_id UUID,
    signal_id UUID,
    contractor_id UUID,
    cosine_score NUMERIC,
    signal_title TEXT,
    signal_trades TEXT[],
    contractor_name TEXT,
    contractor_primary_trade TEXT,
    contractor_secondary_trades TEXT[],
    contractor_capabilities TEXT
) LANGUAGE sql STABLE AS $$
    SELECT m.id, m.signal_id, m.contractor_id, m.vector_cosine_score,
           s.title, s.required_trades,
           c.company_name, c.primary_trade, coalesce(c.secondary_trades, '{}'), c.capabilities_summary
      FROM matched_opportunities m
      JOIN macro_signals s ON s.id = m.signal_id
      JOIN contractors c ON c.id = m.contractor_id
     WHERE m.match_tier = 'secondary_niche'
       AND m.match_status = 'detected'
       AND NOT EXISTS (
           SELECT 1 FROM match_verifications v
            WHERE v.match_id = m.id AND v.model = verifier_model
       )
     ORDER BY m.vector_cosine_score DESC, m.id
     LIMIT batch_limit
$$;
