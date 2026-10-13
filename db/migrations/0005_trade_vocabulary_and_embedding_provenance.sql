-- =============================================================================
-- 0005_trade_vocabulary_and_embedding_provenance.sql
--
-- 1. Canonical trade vocabulary, enforced in the database.
--    0004 normalised trades at ingestion only; anything written another way (a script, a manual
--    fix, a future worker) could still store "general_plumbing" and silently never match.
--    `trade_categories` mirrors TRADE_CATEGORIES in lib/pipeline/normalizer.ts — a test asserts the
--    two are identical — and triggers reject any trade value outside it on every table that stores
--    trades, including regulatory_policies.affected_trades, which closes the signal-to-policy loop.
--    `canonical_naics` becomes derived, so it can never disagree with the trades it describes.
--
-- 2. Embedding provenance.
--    Similarity is only meaningful between vectors from the same model AND composition. Every
--    vector now records the model and canonical weight that produced it; a vector written without
--    that provenance (seed data, legacy rows, a direct UPDATE) is marked stale automatically. The
--    re-embedding runner (npm run embeddings:reembed) selects exactly the stale rows.
--
-- Upgrading a database with legacy trade values: this migration maps mechanical variants itself
-- ("Liquid Cooling" -> liquid_cooling) and FAILS, listing every value it could not map, for anything
-- that needs the colloquial lexicon ("sparkies"). Run `npm run trades:normalize` first — it applies
-- the full TypeScript lexicon and reports what even that cannot map — then re-run the migration.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1a. Vocabulary. Keep identical to TRADE_CATEGORIES (tests/db/vocabulary.integration.test.ts).
-- -----------------------------------------------------------------------------
CREATE TABLE trade_categories (
    slug VARCHAR(100) PRIMARY KEY CHECK (slug ~ '^[a-z][a-z0-9_]*$'),
    naics VARCHAR(6) NOT NULL CHECK (naics ~ '^[0-9]{6}$'),
    naics_title TEXT NOT NULL,
    label TEXT NOT NULL
);

INSERT INTO trade_categories (slug, naics, naics_title, label) VALUES
    ('electrical', '238210', 'Electrical Contractors and Other Wiring Installation Contractors', 'Electrical'),
    ('high_voltage_electrical', '238210', 'Electrical Contractors and Other Wiring Installation Contractors', 'High-voltage electrical (switchgear, substations, transformers)'),
    ('power_line', '237130', 'Power and Communication Line and Related Structures Construction', 'Power and communication line work'),
    ('hvac', '238220', 'Plumbing, Heating, and Air-Conditioning Contractors', 'HVAC'),
    ('liquid_cooling', '238220', 'Plumbing, Heating, and Air-Conditioning Contractors', 'Data-center liquid cooling'),
    ('plumbing', '238220', 'Plumbing, Heating, and Air-Conditioning Contractors', 'Plumbing and pipefitting'),
    ('site_preparation', '238910', 'Site Preparation Contractors', 'Site preparation and earthwork'),
    ('concrete', '238110', 'Poured Concrete Foundation and Structure Contractors', 'Concrete'),
    ('structural_steel', '238120', 'Structural Steel and Precast Concrete Contractors', 'Structural steel and rebar'),
    ('masonry', '238140', 'Masonry Contractors', 'Masonry'),
    ('roofing', '238160', 'Roofing Contractors', 'Roofing'),
    ('drywall_insulation', '238310', 'Drywall and Insulation Contractors', 'Drywall and insulation'),
    ('painting', '238320', 'Painting and Wall Covering Contractors', 'Painting and coatings'),
    ('welding', '238190', 'Other Foundation, Structure, and Building Exterior Contractors', 'Welding (on-site)'),
    ('water_sewer', '237110', 'Water and Sewer Line and Related Structures Construction', 'Water and sewer lines'),
    ('environmental_remediation', '562910', 'Remediation Services', 'Environmental remediation'),
    ('cnc_machining', '332710', 'Machine Shops', 'CNC machining');

-- -----------------------------------------------------------------------------
-- 1b. Helpers.
-- -----------------------------------------------------------------------------

-- Values in `vals` that are not canonical slugs.
CREATE FUNCTION unknown_trades(vals TEXT[]) RETURNS TEXT[]
LANGUAGE sql STABLE AS $$
    SELECT COALESCE(array_agg(DISTINCT v ORDER BY v), '{}')
      FROM unnest(COALESCE(vals, '{}')) AS v
     WHERE NOT EXISTS (SELECT 1 FROM trade_categories t WHERE t.slug = v)
$$;

-- Sorted, distinct NAICS codes for a set of canonical slugs.
CREATE FUNCTION naics_for_trades(vals TEXT[]) RETURNS TEXT[]
LANGUAGE sql STABLE AS $$
    SELECT COALESCE(array_agg(DISTINCT t.naics ORDER BY t.naics), '{}')
      FROM trade_categories t
     WHERE t.slug = ANY (COALESCE(vals, '{}'))
$$;

-- Mechanical-only canonicalisation: case, whitespace and hyphens. Returns NULL when that is not
-- enough; the colloquial lexicon lives in TypeScript and is applied by `npm run trades:normalize`.
CREATE FUNCTION mechanical_trade_slug(value TEXT) RETURNS TEXT
LANGUAGE sql STABLE AS $$
    SELECT t.slug FROM trade_categories t
     WHERE t.slug = regexp_replace(lower(btrim(value)), '[\s\-]+', '_', 'g')
$$;

CREATE FUNCTION mechanical_trade_array(vals TEXT[]) RETURNS TEXT[]
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN vals IS NULL THEN NULL ELSE COALESCE(
        (SELECT array_agg(DISTINCT COALESCE(mechanical_trade_slug(v), v) ORDER BY COALESCE(mechanical_trade_slug(v), v))
           FROM unnest(vals) AS v),
        '{}') END
$$;

-- -----------------------------------------------------------------------------
-- 1c. Backfill mechanical variants, then refuse to continue past anything unmapped.
-- -----------------------------------------------------------------------------
ALTER TABLE regulatory_policies
    ADD COLUMN canonical_naics TEXT[] NOT NULL DEFAULT '{}';

UPDATE contractors
   SET primary_trade = COALESCE(mechanical_trade_slug(primary_trade), primary_trade),
       secondary_trades = mechanical_trade_array(secondary_trades),
       standardized_category = mechanical_trade_array(standardized_category);

UPDATE macro_signals
   SET required_trades = mechanical_trade_array(required_trades),
       standardized_category = mechanical_trade_array(standardized_category);

UPDATE regulatory_policies
   SET affected_trades = mechanical_trade_array(affected_trades);

DO $$
DECLARE
    report TEXT;
BEGIN
    SELECT string_agg(format('%s.%s = %L (%s row%s)', tbl, col, val, n, CASE WHEN n = 1 THEN '' ELSE 's' END), '; '
                      ORDER BY tbl, col, val)
      INTO report
      FROM (
        SELECT 'contractors' AS tbl, 'primary_trade' AS col, primary_trade AS val, count(*) AS n
          FROM contractors WHERE cardinality(unknown_trades(ARRAY[primary_trade])) > 0 GROUP BY primary_trade
        UNION ALL
        SELECT 'contractors', 'secondary_trades', v, count(*)
          FROM contractors, unnest(unknown_trades(secondary_trades)) AS v GROUP BY v
        UNION ALL
        SELECT 'contractors', 'standardized_category', v, count(*)
          FROM contractors, unnest(unknown_trades(standardized_category)) AS v GROUP BY v
        UNION ALL
        SELECT 'macro_signals', 'required_trades', v, count(*)
          FROM macro_signals, unnest(unknown_trades(required_trades)) AS v GROUP BY v
        UNION ALL
        SELECT 'macro_signals', 'standardized_category', v, count(*)
          FROM macro_signals, unnest(unknown_trades(standardized_category)) AS v GROUP BY v
        UNION ALL
        SELECT 'regulatory_policies', 'affected_trades', v, count(*)
          FROM regulatory_policies, unnest(unknown_trades(affected_trades)) AS v GROUP BY v
      ) AS unmapped;

    IF report IS NOT NULL THEN
        RAISE EXCEPTION 'Unmapped trade values: %', report
            USING HINT = 'Run `npm run trades:normalize` (applies the full colloquial lexicon), fix or remove '
                         'whatever it still reports, then re-run `npm run db:migrate`.';
    END IF;
END;
$$;

UPDATE contractors
   SET canonical_naics = naics_for_trades(ARRAY[primary_trade] || COALESCE(secondary_trades, '{}') || standardized_category);
UPDATE macro_signals
   SET canonical_naics = naics_for_trades(required_trades || standardized_category);
UPDATE regulatory_policies
   SET canonical_naics = naics_for_trades(affected_trades);

-- -----------------------------------------------------------------------------
-- 1d. Enforce on every write, and derive canonical_naics.
-- -----------------------------------------------------------------------------
CREATE FUNCTION raise_unknown_trades(bad TEXT[], location TEXT) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
    IF cardinality(bad) > 0 THEN
        RAISE EXCEPTION 'trade vocabulary: % contains unknown trade(s) %', location, bad
            USING ERRCODE = '23514',
                  HINT = 'Canonicalise with lib/pipeline/normalizer.ts (canonicalizeTradeList), or add the '
                         'trade to TRADE_CATEGORIES and trade_categories together.';
    END IF;
END;
$$;

CREATE FUNCTION enforce_contractor_trades() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    trades TEXT[] := ARRAY[NEW.primary_trade] || COALESCE(NEW.secondary_trades, '{}') || NEW.standardized_category;
BEGIN
    PERFORM raise_unknown_trades(unknown_trades(trades), 'contractors');
    NEW.canonical_naics := naics_for_trades(trades);
    RETURN NEW;
END;
$$;

CREATE FUNCTION enforce_signal_trades() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    trades TEXT[] := NEW.required_trades || NEW.standardized_category;
BEGIN
    PERFORM raise_unknown_trades(unknown_trades(trades), 'macro_signals');
    NEW.canonical_naics := naics_for_trades(trades);
    RETURN NEW;
END;
$$;

CREATE FUNCTION enforce_policy_trades() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM raise_unknown_trades(unknown_trades(NEW.affected_trades), 'regulatory_policies.affected_trades');
    NEW.canonical_naics := naics_for_trades(NEW.affected_trades);
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_contractors_trade_vocabulary
    BEFORE INSERT OR UPDATE OF primary_trade, secondary_trades, standardized_category, canonical_naics ON contractors
    FOR EACH ROW EXECUTE FUNCTION enforce_contractor_trades();

CREATE TRIGGER trg_macro_signals_trade_vocabulary
    BEFORE INSERT OR UPDATE OF required_trades, standardized_category, canonical_naics ON macro_signals
    FOR EACH ROW EXECUTE FUNCTION enforce_signal_trades();

CREATE TRIGGER trg_regulatory_policies_trade_vocabulary
    BEFORE INSERT OR UPDATE OF affected_trades, canonical_naics ON regulatory_policies
    FOR EACH ROW EXECUTE FUNCTION enforce_policy_trades();

CREATE INDEX idx_regulatory_policies_naics ON regulatory_policies USING GIN (canonical_naics);

-- -----------------------------------------------------------------------------
-- 2. Embedding provenance on every table that stores a vector.
-- -----------------------------------------------------------------------------
ALTER TABLE contractors
    ADD COLUMN embedding_model TEXT,
    ADD COLUMN embedding_canonical_weight NUMERIC(4, 3),
    ADD COLUMN embedded_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE macro_signals
    ADD COLUMN embedding_model TEXT,
    ADD COLUMN embedding_canonical_weight NUMERIC(4, 3),
    ADD COLUMN embedded_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE regulatory_policies
    ADD COLUMN embedding_model TEXT,
    ADD COLUMN embedding_canonical_weight NUMERIC(4, 3),
    ADD COLUMN embedded_at TIMESTAMP WITH TIME ZONE;

-- Provenance is all-or-nothing, and only meaningful alongside a vector.
ALTER TABLE contractors ADD CONSTRAINT contractors_embedding_provenance CHECK (
    (embedding_model IS NULL) = (embedded_at IS NULL) AND (embedding_model IS NULL) = (embedding_canonical_weight IS NULL)
    AND (embedding_model IS NULL OR embedding IS NOT NULL));
ALTER TABLE macro_signals ADD CONSTRAINT macro_signals_embedding_provenance CHECK (
    (embedding_model IS NULL) = (embedded_at IS NULL) AND (embedding_model IS NULL) = (embedding_canonical_weight IS NULL)
    AND (embedding_model IS NULL OR embedding IS NOT NULL));
ALTER TABLE regulatory_policies ADD CONSTRAINT regulatory_policies_embedding_provenance CHECK (
    (embedding_model IS NULL) = (embedded_at IS NULL) AND (embedding_model IS NULL) = (embedding_canonical_weight IS NULL)
    AND (embedding_model IS NULL OR embedding IS NOT NULL));

-- A vector changed without new provenance is, by definition, of unknown origin: mark it stale.
-- Writers that embed properly set embedded_at = clock_timestamp() in the same statement.
CREATE FUNCTION clear_stale_embedding_provenance() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE'
       AND NEW.embedding IS DISTINCT FROM OLD.embedding
       AND NEW.embedded_at IS NOT DISTINCT FROM OLD.embedded_at
    THEN
        NEW.embedding_model := NULL;
        NEW.embedding_canonical_weight := NULL;
        NEW.embedded_at := NULL;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_contractors_embedding_provenance
    BEFORE UPDATE OF embedding ON contractors
    FOR EACH ROW EXECUTE FUNCTION clear_stale_embedding_provenance();
CREATE TRIGGER trg_macro_signals_embedding_provenance
    BEFORE UPDATE OF embedding ON macro_signals
    FOR EACH ROW EXECUTE FUNCTION clear_stale_embedding_provenance();
CREATE TRIGGER trg_regulatory_policies_embedding_provenance
    BEFORE UPDATE OF embedding ON regulatory_policies
    FOR EACH ROW EXECUTE FUNCTION clear_stale_embedding_provenance();
