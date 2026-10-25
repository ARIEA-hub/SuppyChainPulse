-- =============================================================================
-- 0023_auto_promotion_and_more_sources.sql — rules that promote themselves, and more registers
--
-- Migration 0022 said nothing may become a policy without a person, because a rule "states an
-- agency and a CFR part, not `hvac`". That was half right, and the half that was wrong is worth
-- stating plainly: it is true of the prose and false of the citation. 40 CFR 745 is lead-based
-- paint and always will be. Where the citation is that specific, the trades follow from it and no
-- judgement is being skipped.
--
-- So automation is allowed, and fenced:
--
--   * per source, off unless switched on — `regulatory_sources.auto_promote`;
--   * only `in_scope` documents, only citations the trade map rates `certain`, and only when the
--     register itself stated an enforcement date. Any of those missing and it queues as before;
--   * the map version is recorded on the policy, so a policy promoted by v1 stays attributable to
--     v1 when v2 changes its mind;
--   * nothing auto-promoted is hidden. `--auto` lists them, and they stay reversible.
--
-- **The blast radius, stated honestly.** An auto-promoted policy makes contractors in matching
-- trades eligible for policy notices, which the matcher queues. It does not send them: dispatch
-- is still a command a person runs with their name on it, and the delivery gate still applies. So
-- the worst case of a wrong mapping is queued outreach that a person sees before it goes, not
-- email that has already gone.
--
-- Also registers the sources found to be reachable, and the ones that are not, with what is
-- actually true of each. EUR-Lex turned out to need no registration at all: the SOAP web service
-- does, but the Publications Office CELLAR SPARQL endpoint is open, and that is what is used.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Auto-promotion, per source and off by default.
-- -----------------------------------------------------------------------------
ALTER TABLE regulatory_sources
    ADD COLUMN auto_promote BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN regulatory_sources.auto_promote IS
    'Whether a document from this source may become a policy without a person, when the trade map '
    'rates its citation certain and the register stated an enforcement date. Off by default: '
    'turning it on is an operations decision, not a deployment.';

-- -----------------------------------------------------------------------------
-- 2. What the policy remembers about how it was decided.
-- -----------------------------------------------------------------------------
ALTER TABLE regulatory_policies
    ADD COLUMN promoted_automatically BOOLEAN NOT NULL DEFAULT FALSE,
    /** The trade-map version that chose `affected_trades`, when a map chose them. */
    ADD COLUMN trade_map_version TEXT,
    /** Which CFR parts drove the choice, in words. Evidence, not decoration. */
    ADD COLUMN trade_rationale TEXT,
    ADD CONSTRAINT regulatory_policies_auto_is_attributable
        CHECK (NOT promoted_automatically OR (trade_map_version IS NOT NULL AND trade_rationale IS NOT NULL));

ALTER TABLE policy_candidates
    ADD COLUMN promoted_automatically BOOLEAN NOT NULL DEFAULT FALSE;

/** The review list for what went through unattended. */
CREATE INDEX idx_candidates_auto ON policy_candidates (reviewed_at DESC)
    WHERE promoted_automatically;

-- -----------------------------------------------------------------------------
-- 3. The registers.
--
-- Two kinds of row. A source with `api_base` can be polled. A source without one is registered
-- anyway, because an operator entering a rule by hand still needs to know where it came from and
-- on what terms — and because a registry that lists only what is easy implies the rest does not
-- exist. `enabled = FALSE` on those: they are reference entries, not poll targets.
-- -----------------------------------------------------------------------------

-- EUR-Lex, via the Publications Office CELLAR SPARQL endpoint. Verified open on 2026-10-26.
INSERT INTO regulatory_sources (code, name, homepage, api_base, default_jurisdiction, licence_note, enabled)
VALUES (
    'EU_EURLEX',
    'EUR-Lex (Publications Office CELLAR)',
    'https://eur-lex.europa.eu',
    'https://publications.europa.eu/webapi/rdf/sparql',
    'US-FEDERAL',
    'Open SPARQL endpoint, no registration and no key — the registration requirement applies to the '
    'separate SOAP web service, which is not used. Reuse of Commission documents is permitted under '
    'Decision 2011/833/EU with the source acknowledged. Be polite: few concurrent queries, and the '
    'endpoint times out at around a minute. NOTE: default_jurisdiction is a placeholder until an EU '
    'boundary is loaded — an EU rule scoped to US-FEDERAL would reach the wrong contractors, so this '
    'source stays disabled until that boundary exists.',
    FALSE
);

-- Reference entries: real sources, no machine interface, entered by hand.
INSERT INTO regulatory_sources (code, name, homepage, api_base, default_jurisdiction, licence_note, enabled)
VALUES
(
    'IN_EGAZETTE',
    'The Gazette of India (e-Gazette)',
    'https://egazette.gov.in',
    NULL,
    'US-FEDERAL',
    'No API and no bulk feed; the site publishes PDFs behind a search form. Free to download. '
    'Scraping it is possible but the layout changes and the PDFs are frequently scanned images, so '
    'rules from here are entered by hand. Each state publishes separately, so this covers the centre '
    'only. default_jurisdiction is a placeholder until an Indian boundary is loaded.',
    FALSE
),
(
    'IN_DPIIT_QCO',
    'DPIIT Quality Control Orders (BIS mandatory certification)',
    'https://www.dpiit.gov.in',
    NULL,
    'US-FEDERAL',
    'Quality Control Orders are the Indian instrument that most directly creates the demand this '
    'platform exists to anticipate: once a QCO is in force, a product may not be made or sold without '
    'BIS certification, with a stated effective date. Published as PDFs and press notes, with no feed. '
    'Entered by hand. default_jurisdiction is a placeholder until an Indian boundary is loaded.',
    FALSE
),
(
    'US_STATE_REGISTERS',
    'US state registers (no uniform interface)',
    'https://www.nass.org',
    NULL,
    'US-FEDERAL',
    'There is no national feed of state rulemaking. Texas publishes an RSS notice per weekly issue '
    'rather than per rule; California and New York publish their registers as documents. Each state '
    'needs its own adapter and its own boundary, so these are entered by hand for now. Note that '
    'state programme approvals often reach the Federal Register as federal instruments, which is why '
    'Virginia and Wyoming rules already appear through US_FEDERAL_REGISTER.',
    FALSE
);

-- The Federal Register is the one source whose trade map coverage has been checked against real
-- documents, so it is the one that gets automation.
UPDATE regulatory_sources SET auto_promote = TRUE WHERE code = 'US_FEDERAL_REGISTER';
