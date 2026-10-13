-- =============================================================================
-- 0004_trade_normalization.sql — canonical trade tags alongside raw signal text
--
-- Unstructured municipal text says "sparky", "dirt work", "HVAC replacement". Ingestion now
-- normalises it (lib/pipeline/normalizer.ts) before embedding and stores both forms:
--
--   raw_signal_text        the source text, verbatim — the audit trail of what was actually said;
--   canonical_naics        NAICS 2022 codes derived from it;
--   standardized_category  platform trade slugs — the vocabulary required_trades and
--                          contractors.primary_trade are matched on.
--
-- Contractors carry the same tags so both sides of a match are embedded the same way; a
-- canonical-weighted signal vector compared against a raw-text contractor vector would not measure
-- what the weighting intends.
-- =============================================================================

ALTER TABLE macro_signals
    ADD COLUMN raw_signal_text TEXT,
    ADD COLUMN canonical_naics TEXT[] NOT NULL DEFAULT '{}',
    ADD COLUMN standardized_category TEXT[] NOT NULL DEFAULT '{}',
    -- NAICS codes are exactly six digits; anything else is a mapping bug, not data.
    ADD CONSTRAINT macro_signals_canonical_naics_format
        CHECK (array_to_string(canonical_naics, ',') ~ '^([0-9]{6}(,[0-9]{6})*)?$');

ALTER TABLE contractors
    ADD COLUMN canonical_naics TEXT[] NOT NULL DEFAULT '{}',
    ADD COLUMN standardized_category TEXT[] NOT NULL DEFAULT '{}',
    ADD CONSTRAINT contractors_canonical_naics_format
        CHECK (array_to_string(canonical_naics, ',') ~ '^([0-9]{6}(,[0-9]{6})*)?$');

CREATE INDEX idx_macro_signals_naics ON macro_signals USING GIN (canonical_naics);
CREATE INDEX idx_macro_signals_category ON macro_signals USING GIN (standardized_category);
CREATE INDEX idx_contractors_naics ON contractors USING GIN (canonical_naics);
CREATE INDEX idx_contractors_category ON contractors USING GIN (standardized_category);

COMMENT ON COLUMN macro_signals.raw_signal_text IS
    'Unstructured source text exactly as ingested. Never used for outreach copy; for confidential '
    'signals it may contain the project identity, so treat it with the same care as title.';
