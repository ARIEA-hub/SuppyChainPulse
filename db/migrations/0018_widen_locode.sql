-- =============================================================================
-- 0018_widen_locode.sql — one real port does not fit a textbook LOCODE
--
-- A UN/LOCODE is five characters, so VARCHAR(10) looked generous. The published PortWatch data
-- contains `RO GAL-0001` — eleven characters, a Romanian berth-level identifier that is not a plain
-- LOCODE at all. Widened rather than truncated: a silently shortened identifier is worse than a
-- long one, because it still joins to something.
-- =============================================================================

ALTER TABLE ports ALTER COLUMN locode TYPE VARCHAR(24);

COMMENT ON COLUMN ports.locode IS
    'UN/LOCODE as published by PortWatch. Usually five characters, but the source includes '
    'berth-level identifiers such as ''RO GAL-0001'', so do not assume the standard length.';
