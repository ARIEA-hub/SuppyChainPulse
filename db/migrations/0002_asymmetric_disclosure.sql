-- =============================================================================
-- 0002_asymmetric_disclosure.sql — Asymmetric Signal Masking
--
-- Supersedes the Phase 1 behaviour where `project_visibility_state = false` halted the pipeline
-- outright (spec §10 test 2). A confidential signal now fans out along two paths, neither of
-- which discloses the project itself:
--
--   1. Targeted Routing  — matched to VERIFIED contractors only, with the project's name and
--                          exact geography suppressed ("Confidential Regional Asset").
--   2. Macro Compliance  — policy-driven outreach (BABA, EPA, ...) carrying no project metadata
--                          at all, scoped to the POLICY's jurisdiction rather than the project's
--                          radius (see the note on inference below).
--
-- The safety invariant is narrowed, not removed. Before: a private signal could produce no
-- outreach row. Now: a private signal can never produce a `full` disclosure row. That is the
-- line the trigger below defends, and it is the one that must never break.
--
-- Inference note: scoping policy outreach to the project's 100-mile radius would leak the
-- project's location through the *recipient set* — a contractor comparing notes with peers could
-- triangulate the centre of the notified area. Jurisdiction scoping removes that channel and is
-- also the semantically correct scope for a regulatory notice.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Verified supply network
--
-- Confidential signals are only routed to contractors explicitly marked verified. Defaults to
-- FALSE so enabling this migration cannot retroactively fan confidential work out to every
-- contractor already in the table; verification is an affirmative, auditable act.
-- -----------------------------------------------------------------------------
ALTER TABLE contractors
    ADD COLUMN is_verified BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN verified_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN verified_note TEXT,
    ADD CONSTRAINT contractors_verified_at_present
        CHECK (is_verified = false OR verified_at IS NOT NULL);

COMMENT ON COLUMN contractors.is_verified IS
    'Cleared to receive masked confidential-project outreach. Set only after off-platform vetting.';

-- Partial index: the confidential path filters on this and it is expected to stay a small subset.
CREATE INDEX idx_contractors_verified ON contractors(primary_trade) WHERE is_verified AND is_active;

-- Regulatory jurisdiction a contractor operates under, matched against
-- regulatory_policies.jurisdiction for the compliance path. Nullable because no authoritative
-- jurisdiction geometry exists yet; the policy query degrades to trade-only scoping when unset
-- rather than guessing a mapping from coordinates.
ALTER TABLE contractors ADD COLUMN jurisdiction VARCHAR(100);
CREATE INDEX idx_contractors_jurisdiction ON contractors(jurisdiction) WHERE jurisdiction IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 2. Disclosure mode on every match
--
--   full        — public signal; project name, budget and location may be disclosed.
--   masked      — confidential signal; identity and exact geography suppressed.
--   policy_only — regulatory notice; carries no project reference whatsoever.
-- -----------------------------------------------------------------------------
ALTER TABLE matched_opportunities
    ADD COLUMN disclosure_mode VARCHAR(20) NOT NULL DEFAULT 'full'
        CHECK (disclosure_mode IN ('full', 'masked', 'policy_only')),
    -- A policy notice without a policy is not a policy notice.
    ADD CONSTRAINT matched_opportunities_policy_required
        CHECK (disclosure_mode <> 'policy_only' OR policy_id IS NOT NULL);

COMMENT ON COLUMN matched_opportunities.disclosure_mode IS
    'How much of the signal this row is permitted to reveal. Enforced against '
    'macro_signals.project_visibility_state by trg_matched_opportunities_privacy_gate.';

CREATE INDEX idx_matches_disclosure ON matched_opportunities(disclosure_mode);

-- Policy notices are deduplicated per (contractor, policy) so a contractor is not re-notified of
-- the same regulation by every confidential signal that happens to touch it.
CREATE UNIQUE INDEX idx_matches_policy_notice_unique
    ON matched_opportunities(contractor_id, policy_id)
    WHERE disclosure_mode = 'policy_only';

-- -----------------------------------------------------------------------------
-- 3. Re-point the privacy gate at the narrowed invariant
--
-- The Phase 1 trigger rejected any outreach status for a confidential signal. It now rejects only
-- `full` disclosure, which is the part that would actually expose the project. Masked and
-- policy-only rows are permitted to queue and send.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION enforce_privacy_gate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.disclosure_mode = 'full'
       AND EXISTS (
            SELECT 1 FROM macro_signals s
            WHERE s.id = NEW.signal_id AND s.project_visibility_state = false
       )
    THEN
        RAISE EXCEPTION
            'privacy gate: signal % has project_visibility_state = false; disclosure_mode must be '
            '''masked'' or ''policy_only'', not ''full''', NEW.signal_id
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

-- Fire on disclosure_mode changes too: promoting an existing masked row to full would otherwise
-- slip past a trigger that only watched match_status.
DROP TRIGGER IF EXISTS trg_matched_opportunities_privacy_gate ON matched_opportunities;
CREATE TRIGGER trg_matched_opportunities_privacy_gate
    BEFORE INSERT OR UPDATE OF match_status, disclosure_mode, signal_id ON matched_opportunities
    FOR EACH ROW EXECUTE FUNCTION enforce_privacy_gate();

-- -----------------------------------------------------------------------------
-- 4. Second backstop: a confidential signal's identifying text must never be copied into a
--    masked or policy-only row's outreach body.
--
-- The pipeline builds masked copy from a redacted payload, so the model never receives the
-- project title in the first place. This catches the case the application layer cannot: a manual
-- UPDATE, a future worker, or a regression that reintroduces the raw title.
-- -----------------------------------------------------------------------------
CREATE FUNCTION enforce_masked_copy_redaction() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    signal_title TEXT;
BEGIN
    IF NEW.disclosure_mode = 'full' OR NEW.generated_copy IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT s.title INTO signal_title
      FROM macro_signals s
     WHERE s.id = NEW.signal_id AND s.project_visibility_state = false;

    -- Only meaningful titles are checked; a one-word title would false-positive on common text.
    IF signal_title IS NOT NULL AND length(signal_title) >= 8
       AND position(lower(signal_title) IN lower(NEW.generated_copy)) > 0
    THEN
        RAISE EXCEPTION
            'disclosure leak: outreach copy for signal % (disclosure_mode=%) contains the '
            'confidential project title', NEW.signal_id, NEW.disclosure_mode
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_matched_opportunities_redaction
    BEFORE INSERT OR UPDATE OF generated_copy, disclosure_mode ON matched_opportunities
    FOR EACH ROW EXECUTE FUNCTION enforce_masked_copy_redaction();
