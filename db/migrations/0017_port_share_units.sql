-- =============================================================================
-- 0017_port_share_units.sql — say what unit the port shares are in
--
-- PortWatch publishes `share_country_maritime_import` as a PERCENTAGE: a port that handles all of
-- its country's maritime imports reads 100, not 1. Stored here as a fraction so that multiplying a
-- share by a national total is correct without a hidden factor of a hundred — and commented,
-- because a column called "share" holding 0.42 or 42 is exactly the ambiguity that produces a
-- hundredfold error nobody notices until the number is in a board pack.
-- =============================================================================

COMMENT ON COLUMN ports.share_country_maritime_import IS
    'Fraction (0-1) of the country''s maritime imports handled by this port. The IMF PortWatch '
    'source publishes this as a percentage; the ingester divides by 100.';

COMMENT ON COLUMN ports.share_country_maritime_export IS
    'Fraction (0-1) of the country''s maritime exports handled by this port. Source publishes percent.';
