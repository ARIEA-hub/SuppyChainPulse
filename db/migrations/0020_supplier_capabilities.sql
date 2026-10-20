-- =============================================================================
-- 0020_supplier_capabilities.sql — what suppliers can make, what is needed, and who to tell
--
-- Matching a requirement to a catalogue finds the suppliers who already list the exact item. In a
-- shortage that is the wrong set: the firm with the right machines, the right material experience
-- and no listing is often quicker to qualify than the one whose catalogue matches and whose order
-- book is full.
--
-- So capability is stored as a **process envelope** — the range each machine can hold, the
-- materials the shop actually works, the processes it owns, the certifications it holds, the volume
-- it can absorb — and a requirement is assessed against that. The assessment distinguishes three
-- things a catalogue search collapses into one:
--
--   * a machine limit, which is a real no;
--   * a change they could make, which is a lead time;
--   * an attribute nobody has asked them about, which is a phone call.
--
-- Requirements can cite the regulation that created them. That matters for the message: a rule
-- taking effect on a date moves the whole market at once, so a supplier hearing about it early can
-- prepare capacity rather than discover the demand alongside everyone else.
--
-- Nothing here sends anything. Intimations are drafted and held; dispatch goes through the same
-- screening, consent, suppression and footer gates as any other outreach, enforced in the database.
-- =============================================================================

CREATE TABLE supplier_capabilities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    counterparty_id UUID NOT NULL REFERENCES counterparties(id) ON DELETE CASCADE,

    /** Trade slugs from the shared vocabulary, so this joins to the matcher's world. */
    trades TEXT[] NOT NULL DEFAULT '{}',
    /** Processes owned in-house: cnc_5_axis, casting, welding_tig, injection_moulding. */
    processes TEXT[] NOT NULL DEFAULT '{}',
    /** Routinely subcontracted — the difference between "cannot" and "does not". */
    subcontracted_processes TEXT[] NOT NULL DEFAULT '{}',
    certifications TEXT[] NOT NULL DEFAULT '{}',

    /** Units a month they could devote to one order. NULL means not stated, not unlimited. */
    monthly_capacity_units INT CHECK (monthly_capacity_units IS NULL OR monthly_capacity_units >= 0),
    /** True when they assemble bought-in parts: a route to supply even past a machine limit. */
    can_integrate BOOLEAN NOT NULL DEFAULT FALSE,

    notes TEXT,
    updated_by TEXT NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),

    UNIQUE (counterparty_id)
);

CREATE INDEX idx_capabilities_trades ON supplier_capabilities USING GIN (trades);
CREATE INDEX idx_capabilities_processes ON supplier_capabilities USING GIN (processes);

/**
 * One envelope per attribute the shop can speak to.
 *
 * A numeric envelope carries its unit, because a shop quoting litres a minute and a requirement
 * quoting cubic metres an hour describe the same capability and must compare equal.
 */
CREATE TABLE capability_envelopes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    capability_id UUID NOT NULL REFERENCES supplier_capabilities(id) ON DELETE CASCADE,
    /** Matches the requirement attribute key: flow_rate, body_length, wetted_material. */
    attribute_key TEXT NOT NULL,
    kind VARCHAR(8) NOT NULL CHECK (kind IN ('range', 'set', 'boolean')),

    min_value NUMERIC,
    max_value NUMERIC,
    unit TEXT,
    set_values TEXT[],
    bool_value BOOLEAN,

    UNIQUE (capability_id, attribute_key),
    -- Each kind carries exactly the fields it needs, so a half-filled envelope cannot be stored.
    CONSTRAINT envelope_shape CHECK (
        (kind = 'range' AND min_value IS NOT NULL AND max_value IS NOT NULL AND unit IS NOT NULL
             AND max_value >= min_value AND set_values IS NULL AND bool_value IS NULL)
        OR (kind = 'set' AND set_values IS NOT NULL AND array_length(set_values, 1) > 0
             AND min_value IS NULL AND max_value IS NULL AND bool_value IS NULL)
        OR (kind = 'boolean' AND bool_value IS NOT NULL
             AND min_value IS NULL AND max_value IS NULL AND set_values IS NULL)
    )
);

-- -----------------------------------------------------------------------------
-- Requirements
-- -----------------------------------------------------------------------------
CREATE TABLE requirements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    label TEXT NOT NULL CHECK (length(btrim(label)) > 0),
    description TEXT,

    /** The specification, in the same shape the compatibility engine reads. */
    attributes JSONB NOT NULL,

    quantity_units INT CHECK (quantity_units IS NULL OR quantity_units > 0),
    needed_by DATE,

    /** The rule that created this need, when there is one. */
    regulatory_policy_id UUID REFERENCES regulatory_policies(id) ON DELETE SET NULL,
    /** Where the requirement applies, for jurisdiction-scoped rules. */
    jurisdiction VARCHAR(100),

    status VARCHAR(16) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sourcing', 'closed')),
    created_by TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_requirements_policy ON requirements (regulatory_policy_id) WHERE regulatory_policy_id IS NOT NULL;
CREATE INDEX idx_requirements_open ON requirements (status, needed_by) WHERE status <> 'closed';

COMMENT ON TABLE requirements IS
    'What is needed, optionally citing the regulation that created it. A rule with an enforcement '
    'date moves the whole market at once, which is why the link is kept rather than described.';

-- -----------------------------------------------------------------------------
-- Matches and intimations
-- -----------------------------------------------------------------------------
CREATE TABLE requirement_matches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    requirement_id UUID NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    counterparty_id UUID NOT NULL REFERENCES counterparties(id) ON DELETE CASCADE,

    verdict VARCHAR(14) NOT NULL CHECK (verdict IN ('direct', 'adaptable', 'integrable', 'indeterminate', 'incapable')),
    /** Weeks before they could ship, driven by the slowest adaptation. */
    lead_time_weeks NUMERIC(6, 1),
    score NUMERIC(5, 4) NOT NULL CHECK (score >= 0 AND score <= 1),
    /** Every gap and what it would take to close it. */
    gaps JSONB NOT NULL DEFAULT '[]',

    assessed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),

    UNIQUE (requirement_id, counterparty_id)
);

CREATE INDEX idx_requirement_matches_best
    ON requirement_matches (requirement_id, verdict, lead_time_weeks);

CREATE TABLE requirement_intimations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    match_id UUID NOT NULL REFERENCES requirement_matches(id) ON DELETE CASCADE,

    urgency VARCHAR(10) NOT NULL CHECK (urgency IN ('immediate', 'soon', 'enquiry')),
    subject TEXT NOT NULL,
    body TEXT NOT NULL,

    /**
     * drafted  — written, nobody told. The only state this system can reach on its own.
     * approved — a person decided it should go.
     * sent     — actually dispatched. No sender exists yet, so nothing reaches this.
     * withheld — deliberately not sent, with a reason.
     */
    status VARCHAR(10) NOT NULL DEFAULT 'drafted' CHECK (status IN ('drafted', 'approved', 'sent', 'withheld')),
    approved_by TEXT,
    withheld_reason TEXT,

    drafted_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    sent_at TIMESTAMP WITH TIME ZONE,

    CONSTRAINT intimation_approval_attributed
        CHECK (status <> 'approved' OR approved_by IS NOT NULL),
    CONSTRAINT intimation_withholding_explained
        CHECK (status <> 'withheld' OR length(btrim(coalesce(withheld_reason, ''))) > 0),
    CONSTRAINT intimation_sent_has_time
        CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
    UNIQUE (match_id)
);

CREATE INDEX idx_intimations_pending ON requirement_intimations (status, urgency) WHERE status = 'drafted';

/**
 * An intimation to a counterparty is outreach, so it meets the same bar as any other.
 *
 * Reuses the screening gate rather than restating it: a counterparty linked to a contractor who
 * has no current clear denied-party result cannot be written to, however promising the match.
 */
CREATE FUNCTION enforce_intimation_compliance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    linked_contractor UUID;
BEGIN
    IF NEW.status NOT IN ('approved', 'sent') THEN
        RETURN NEW;
    END IF;

    SELECT c.contractor_id INTO linked_contractor
      FROM requirement_matches m
      JOIN counterparties c ON c.id = m.counterparty_id
     WHERE m.id = NEW.match_id;

    IF linked_contractor IS NOT NULL AND NOT contractor_screening_ok(linked_contractor) THEN
        RAISE EXCEPTION
            'sanctions screening: this counterparty has no current clear screening result, so an '
            'intimation cannot be approved or sent'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_intimation_compliance
    BEFORE INSERT OR UPDATE ON requirement_intimations
    FOR EACH ROW EXECUTE FUNCTION enforce_intimation_compliance();

/** Who to ring first about an open requirement: soonest supply, best fit, with the reason. */
CREATE VIEW requirement_supply_options AS
SELECT r.id AS requirement_id,
       r.label AS requirement,
       r.needed_by,
       r.quantity_units,
       p.policy_code AS driven_by,
       c.id AS counterparty_id,
       c.legal_name AS supplier,
       m.verdict,
       m.lead_time_weeks,
       m.score,
       m.gaps,
       i.status AS intimation_status,
       i.urgency
  FROM requirements r
  JOIN requirement_matches m ON m.requirement_id = r.id
  JOIN counterparties c ON c.id = m.counterparty_id
  LEFT JOIN regulatory_policies p ON p.id = r.regulatory_policy_id
  LEFT JOIN requirement_intimations i ON i.match_id = m.id
 WHERE r.status <> 'closed'
   AND m.verdict <> 'incapable'
 ORDER BY r.needed_by NULLS LAST,
          CASE m.verdict WHEN 'direct' THEN 0 WHEN 'adaptable' THEN 1 WHEN 'integrable' THEN 2 ELSE 3 END,
          m.lead_time_weeks NULLS LAST;
