-- =============================================================================
-- 0016_ports_and_activity.sql — real ports and real throughput, replacing invented nodes
--
-- `trade_nodes` has been carrying four fabricated rows — "Demo Mumbai Works", "Demo Jebel Ali FTZ"
-- and so on — with no coordinates at all. Every route the arbitrage engine priced, every hazard
-- check, every map view rested on them. The arithmetic was right and the world it described did not
-- exist.
--
-- IMF PortWatch publishes the real thing: 2,065 geolocated ports and 28 chokepoints, with daily
-- port calls and import/export tonnage by vessel class back to 2019, derived from satellite AIS.
-- It is public, free and needs no key, which is why it is the backbone rather than a paid feed.
--
-- Three things this schema insists on:
--
--   1. **Observations are dated and sourced.** `port_daily_activity` is one row per port per day
--      with the vintage it was retrieved under. PortWatch revises published values, so a figure
--      without a retrieval date cannot be reproduced and a backtest built on it can quietly cheat.
--   2. **Reference and observation are separate tables.** A port's position barely changes; its
--      throughput changes daily. Mixing them would rewrite history on every refresh.
--   3. **Trade nodes point at ports rather than duplicating them.** A node is a role in a route —
--      origin, hub, destination — and the port is the physical place. Keeping them apart means a
--      lane can be re-pointed without inventing a new location.
-- =============================================================================

CREATE TABLE ports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    /** PortWatch's own identifier, e.g. 'port1114'. Stable across refreshes. */
    portwatch_id TEXT NOT NULL UNIQUE,
    port_name TEXT NOT NULL,
    country TEXT,
    country_code CHAR(3) CHECK (country_code IS NULL OR country_code ~ '^[A-Z]{3}$'),
    continent TEXT,
    /** UN/LOCODE where PortWatch supplies one: the join key to most other trade data. */
    locode VARCHAR(10),
    location GEOGRAPHY(POINT, 4326) NOT NULL,

    /** Vessel counts seen at this port, by class, over the reference period. */
    vessel_count_total INT,
    vessel_count_container INT,
    vessel_count_dry_bulk INT,
    vessel_count_general_cargo INT,
    vessel_count_roro INT,
    vessel_count_tanker INT,

    /** The industries PortWatch associates with the port, most significant first. */
    industry_top1 TEXT,
    industry_top2 TEXT,
    industry_top3 TEXT,

    /** This port's share of its country's maritime imports and exports. */
    share_country_maritime_import NUMERIC(6, 5),
    share_country_maritime_export NUMERIC(6, 5),

    source TEXT NOT NULL DEFAULT 'imf_portwatch',
    retrieved_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_ports_location ON ports USING GIST (location);
CREATE INDEX idx_ports_country ON ports (country_code);
CREATE INDEX idx_ports_locode ON ports (locode) WHERE locode IS NOT NULL;

COMMENT ON TABLE ports IS
    'Real geolocated ports from IMF PortWatch (public, free, AIS-derived). Replaces the invented '
    'trade nodes the routing engine previously priced routes against.';

CREATE TABLE chokepoints (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    portwatch_id TEXT NOT NULL UNIQUE,
    chokepoint_name TEXT NOT NULL,
    location GEOGRAPHY(POINT, 4326),
    source TEXT NOT NULL DEFAULT 'imf_portwatch',
    retrieved_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp()
);

COMMENT ON TABLE chokepoints IS
    'The 28 maritime chokepoints PortWatch tracks — Suez, Hormuz, Panama, Malacca and the rest. '
    'Daily transit counts live in chokepoint_daily_transits.';

-- -----------------------------------------------------------------------------
-- Observations
-- -----------------------------------------------------------------------------
CREATE TABLE port_daily_activity (
    port_id UUID NOT NULL REFERENCES ports(id) ON DELETE CASCADE,
    activity_date DATE NOT NULL,

    portcalls INT,
    portcalls_container INT,
    portcalls_dry_bulk INT,
    portcalls_general_cargo INT,
    portcalls_roro INT,
    portcalls_tanker INT,
    portcalls_cargo INT,

    /** Estimated tonnage, by vessel class. */
    import_tonnes INT,
    import_container INT,
    import_dry_bulk INT,
    import_general_cargo INT,
    import_roro INT,
    import_tanker INT,
    export_tonnes INT,
    export_container INT,
    export_dry_bulk INT,
    export_general_cargo INT,
    export_roro INT,
    export_tanker INT,

    /** When this row was fetched. PortWatch revises, so the vintage is part of the fact. */
    retrieved_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),

    PRIMARY KEY (port_id, activity_date)
);

CREATE INDEX idx_port_activity_date ON port_daily_activity (activity_date DESC);

CREATE TABLE chokepoint_daily_transits (
    chokepoint_id UUID NOT NULL REFERENCES chokepoints(id) ON DELETE CASCADE,
    transit_date DATE NOT NULL,

    transits INT,
    transits_container INT,
    transits_dry_bulk INT,
    transits_general_cargo INT,
    transits_roro INT,
    transits_tanker INT,

    /** Capacity in metric tons passing through. */
    capacity INT,
    capacity_container INT,
    capacity_dry_bulk INT,
    capacity_general_cargo INT,
    capacity_roro INT,
    capacity_tanker INT,

    retrieved_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),

    PRIMARY KEY (chokepoint_id, transit_date)
);

CREATE INDEX idx_chokepoint_transits_date ON chokepoint_daily_transits (transit_date DESC);

-- -----------------------------------------------------------------------------
-- Trade nodes become roles played by real places.
-- -----------------------------------------------------------------------------
ALTER TABLE trade_nodes
    ADD COLUMN port_id UUID REFERENCES ports(id) ON DELETE SET NULL;

CREATE INDEX idx_trade_nodes_port ON trade_nodes (port_id) WHERE port_id IS NOT NULL;

COMMENT ON COLUMN trade_nodes.port_id IS
    'The real port this node stands for. A node is a role in a route; the port is the physical place.';

/**
 * A port's recent throughput against its own baseline — the honest version of "traffic is down".
 *
 * Compares the last `window_days` with the preceding equal period at the same port, so a global
 * slump does not read as a local problem and vice versa.
 */
CREATE FUNCTION port_activity_trend(target_port UUID, window_days INT DEFAULT 30)
RETURNS TABLE (
    recent_calls BIGINT,
    previous_calls BIGINT,
    recent_import_tonnes BIGINT,
    previous_import_tonnes BIGINT,
    calls_change_ratio NUMERIC,
    observed_from DATE,
    observed_to DATE
) LANGUAGE sql STABLE AS $$
    WITH bounds AS (
        SELECT max(activity_date) AS latest FROM port_daily_activity WHERE port_id = target_port
    ),
    windows AS (
        SELECT
            sum(portcalls) FILTER (WHERE a.activity_date > b.latest - window_days) AS recent_calls,
            sum(portcalls) FILTER (
                WHERE a.activity_date <= b.latest - window_days
                  AND a.activity_date > b.latest - (window_days * 2)
            ) AS previous_calls,
            sum(a.import_tonnes) FILTER (WHERE a.activity_date > b.latest - window_days) AS recent_import,
            sum(a.import_tonnes) FILTER (
                WHERE a.activity_date <= b.latest - window_days
                  AND a.activity_date > b.latest - (window_days * 2)
            ) AS previous_import,
            min(a.activity_date) AS observed_from,
            max(a.activity_date) AS observed_to
          FROM port_daily_activity a CROSS JOIN bounds b
         WHERE a.port_id = target_port
           AND a.activity_date > b.latest - (window_days * 2)
    )
    SELECT recent_calls, previous_calls, recent_import, previous_import,
           CASE WHEN coalesce(previous_calls, 0) = 0 THEN NULL
                ELSE round(recent_calls::numeric / previous_calls, 4) END,
           observed_from, observed_to
      FROM windows
$$;
