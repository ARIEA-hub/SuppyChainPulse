-- =============================================================================
-- 0015_counterparties_and_places.sql — who they are, and exactly where they are
--
-- Two gaps this closes, both of which end in money going somewhere it should not:
--
--   1. **Identity.** The system screens names against sanctions lists, which is necessary and
--      nowhere near sufficient for a trading counterparty. A supplier is identified by statutory
--      numbers — GSTIN, PAN, TAN, CIN, LEI — and by a bank account. Those numbers interlock: a
--      GSTIN contains its holder's PAN, an IEC *is* the PAN. A counterparty whose documents
--      disagree with each other is the single cheapest fraud signal available, and it is free.
--
--   2. **Place.** `location_point` on a contractor is a bare point with no idea how it got there.
--      A gate address typed by a salesperson, a rooftop pin dropped by a surveyor and a centroid
--      guessed from a postcode are wildly different facts, and until now they were the same column.
--      Deliveries go to the wrong gate because of exactly this.
--
-- The design rule for both: **record how good the information is, beside the information.** Every
-- identifier carries the strength of its check (`format`, `checksum`, `verified`) and every address
-- carries how its coordinates were obtained and how precise they are. A rooftop-accurate pin
-- confirmed by a human outranks an autocompleted one, and nothing here lets the two be confused.
--
-- Deliberately NOT done: storing full bank account numbers in the clear beyond what is needed to
-- pay, and claiming `verified` for anything. Nothing in this system talks to the GST portal, the
-- MCA register or a bank, so `verified` stays unused until something does.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Counterparties: the legal entities we trade with, as distinct from contractors we contact.
-- -----------------------------------------------------------------------------
CREATE TABLE counterparties (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    /** Registered legal name, not the trading name. */
    legal_name TEXT NOT NULL CHECK (length(btrim(legal_name)) > 0),
    trading_name TEXT,
    /** ISO 3166-1 alpha-3 of the jurisdiction the entity is registered in. */
    country_code CHAR(3) NOT NULL CHECK (country_code ~ '^[A-Z]{3}$'),
    role VARCHAR(16) NOT NULL CHECK (role IN ('supplier', 'customer', 'logistics', 'own_facility', 'other')),
    /** Links to the contractor row when this counterparty is one we also match and contact. */
    contractor_id UUID REFERENCES contractors(id) ON DELETE SET NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    note TEXT
);

CREATE INDEX idx_counterparties_contractor ON counterparties (contractor_id) WHERE contractor_id IS NOT NULL;
CREATE INDEX idx_counterparties_role ON counterparties (role) WHERE is_active;

COMMENT ON TABLE counterparties IS
    'Legal entities we trade with. Separate from contractors, which are outreach targets: one '
    'counterparty may have no contractor row, and a contractor becomes one only once we transact.';

-- -----------------------------------------------------------------------------
-- 2. Statutory and financial identifiers.
-- -----------------------------------------------------------------------------
CREATE TABLE counterparty_identifiers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    counterparty_id UUID NOT NULL REFERENCES counterparties(id) ON DELETE CASCADE,
    kind VARCHAR(16) NOT NULL CHECK (kind IN (
        'gstin', 'pan', 'tan', 'cin', 'iec', 'udyam',   -- India
        'ifsc', 'bank_account',                          -- banking
        'lei', 'ein', 'duns', 'vat_eu'                   -- international
    )),
    /** As given, for display on documents. */
    value_raw TEXT NOT NULL,
    /** Upper case, separators stripped. All matching and uniqueness uses this. */
    value_normalized TEXT NOT NULL CHECK (value_normalized = upper(value_normalized)),

    /**
     * How far the check got:
     *   format   — shape is right, no published checksum exists to test (PAN, TAN, IFSC)
     *   checksum — a real check digit passes (GSTIN, LEI)
     *   verified — confirmed against the issuing register. Nothing sets this yet.
     */
    confidence VARCHAR(10) NOT NULL DEFAULT 'format' CHECK (confidence IN ('format', 'checksum', 'verified')),
    is_valid BOOLEAN NOT NULL,
    /** What the identifier revealed about itself: embedded PAN, state, entity type. */
    facts JSONB NOT NULL DEFAULT '{}',
    issues TEXT[] NOT NULL DEFAULT '{}',

    checked_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    /** Who entered it. Statutory numbers are an accountable record, like a screening decision. */
    recorded_by TEXT NOT NULL,

    -- One live value per kind per counterparty; history lives in counterparty_identifier_checks.
    UNIQUE (counterparty_id, kind),
    -- The same GSTIN cannot belong to two counterparties: that is either a duplicate record or fraud.
    CONSTRAINT identifier_value_present CHECK (length(btrim(value_normalized)) > 0)
);

CREATE UNIQUE INDEX idx_identifier_unique_holder
    ON counterparty_identifiers (kind, value_normalized)
    WHERE is_valid AND kind IN ('gstin', 'pan', 'cin', 'lei', 'ein', 'duns');

CREATE INDEX idx_identifier_lookup ON counterparty_identifiers (kind, value_normalized);

COMMENT ON COLUMN counterparty_identifiers.confidence IS
    'format: shape only. checksum: a published check digit passes. verified: confirmed with the '
    'issuing register — never set by this system, which talks to no register.';

/** Append-only log of every check, so a number that changed is visible rather than overwritten. */
CREATE TABLE counterparty_identifier_checks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    counterparty_id UUID NOT NULL REFERENCES counterparties(id) ON DELETE CASCADE,
    kind VARCHAR(16) NOT NULL,
    value_normalized TEXT NOT NULL,
    is_valid BOOLEAN NOT NULL,
    confidence VARCHAR(10) NOT NULL,
    issues TEXT[] NOT NULL DEFAULT '{}',
    /** Contradictions found between documents, e.g. GSTIN and PAN naming different holders. */
    cross_check_findings JSONB NOT NULL DEFAULT '[]',
    checked_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    checked_by TEXT NOT NULL
);

CREATE INDEX idx_identifier_checks_recent
    ON counterparty_identifier_checks (counterparty_id, checked_at DESC);

-- -----------------------------------------------------------------------------
-- 3. Places: addresses with their provenance and precision.
-- -----------------------------------------------------------------------------
CREATE TABLE places (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    counterparty_id UUID REFERENCES counterparties(id) ON DELETE CASCADE,

    label TEXT NOT NULL CHECK (length(btrim(label)) > 0),
    kind VARCHAR(20) NOT NULL CHECK (kind IN (
        'factory', 'warehouse', 'office', 'registered_office', 'port', 'site', 'other'
    )),

    -- Structured address. Kept apart from the single-line form so a wrong pin can be re-derived.
    address_line1 TEXT,
    address_line2 TEXT,
    locality TEXT,
    district TEXT,
    region TEXT,
    postal_code TEXT,
    country_code CHAR(3) NOT NULL CHECK (country_code ~ '^[A-Z]{3}$'),
    /** Exactly as the provider or the operator gave it, for display. */
    formatted_address TEXT,

    location GEOGRAPHY(POINT, 4326),

    /**
     * How the coordinates were obtained. This is the column that stops a postcode centroid being
     * mistaken for a gate:
     *   rooftop            — the provider resolved the building itself
     *   range_interpolated — guessed along a street's address range
     *   geometric_centre   — the centre of a street, locality or postcode area
     *   approximate        — provider's own low-confidence answer
     *   manual_pin         — a person dropped it on a map. Often the best fact available.
     *   unresolved         — an address with no coordinates at all
     */
    location_source VARCHAR(20) NOT NULL DEFAULT 'unresolved' CHECK (location_source IN (
        'rooftop', 'range_interpolated', 'geometric_centre', 'approximate', 'manual_pin', 'unresolved'
    )),
    /** Which geocoder answered, or 'operator' for a manual pin. */
    geocoder VARCHAR(32),
    /** The provider's own identifier for the place, for re-querying without re-geocoding. */
    geocoder_place_id TEXT,
    /** Radius in metres within which the true location is expected to lie. */
    accuracy_metres NUMERIC(8, 1) CHECK (accuracy_metres IS NULL OR accuracy_metres >= 0),

    /** A person looked at the pin on a map and said yes. Outranks any automatic result. */
    confirmed_by TEXT,
    confirmed_at TIMESTAMP WITH TIME ZONE,

    is_primary BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    created_by TEXT NOT NULL,
    note TEXT,

    -- Coordinates and their provenance travel together or not at all.
    CONSTRAINT place_location_sourced
        CHECK ((location IS NULL) = (location_source = 'unresolved')),
    -- A confirmation names a person and a time, or is not a confirmation.
    CONSTRAINT place_confirmation_attributed
        CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL))
);

CREATE INDEX idx_places_location ON places USING GIST (location);
CREATE INDEX idx_places_counterparty ON places (counterparty_id);
CREATE UNIQUE INDEX idx_places_one_primary
    ON places (counterparty_id, kind) WHERE is_primary;

COMMENT ON COLUMN places.location_source IS
    'How the coordinates were obtained. A postcode centroid and a rooftop pin are different facts; '
    'storing them in the same column without this would let a delivery go to the wrong gate.';

/**
 * Is this place precise enough to deliver to?
 *
 * A human-confirmed pin qualifies whatever produced it, because somebody looked. Otherwise the
 * answer must be rooftop-grade and inside the tolerance.
 */
CREATE FUNCTION place_is_deliverable(place places, tolerance_metres NUMERIC DEFAULT 100)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
    SELECT place.location IS NOT NULL
       AND (
            place.confirmed_by IS NOT NULL
            OR (place.location_source IN ('rooftop', 'manual_pin')
                AND coalesce(place.accuracy_metres, tolerance_metres + 1) <= tolerance_metres)
       )
$$;

/** Everything with a position, for the map: own facilities, counterparties, trade nodes. */
CREATE VIEW map_locations AS
SELECT p.id,
       'place'::text AS layer,
       p.label,
       p.kind,
       c.legal_name AS owner,
       c.role,
       ST_Y(p.location::geometry) AS latitude,
       ST_X(p.location::geometry) AS longitude,
       p.location_source,
       p.accuracy_metres,
       p.confirmed_by IS NOT NULL AS confirmed,
       place_is_deliverable(p) AS deliverable
  FROM places p
  LEFT JOIN counterparties c ON c.id = p.counterparty_id
 WHERE p.location IS NOT NULL
UNION ALL
SELECT n.id, 'trade_node', n.node_name, n.facility_type, NULL, NULL,
       ST_Y(n.location_point::geometry), ST_X(n.location_point::geometry),
       'geometric_centre', NULL, FALSE, FALSE
  FROM trade_nodes n
 WHERE n.location_point IS NOT NULL
UNION ALL
SELECT c.id, 'contractor', c.company_name, c.primary_trade, NULL, NULL,
       ST_Y(c.location_point::geometry), ST_X(c.location_point::geometry),
       'geometric_centre', NULL, FALSE, FALSE
  FROM contractors c
 WHERE c.location_point IS NOT NULL AND c.is_active;
