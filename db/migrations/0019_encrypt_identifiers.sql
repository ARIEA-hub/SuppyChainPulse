-- =============================================================================
-- 0019_encrypt_identifiers.sql — statutory numbers stop being stored in the clear
--
-- 0015 stored GSTIN, PAN, TAN, CIN and bank account numbers as plain text, with a unique index on
-- the plain value. That was wrong, and this migration is the correction.
--
-- These numbers identify a real business and, for a sole trader, a real person. They cannot be
-- rotated after a leak the way a password can, and one database copy, backup or support screenshot
-- exposes every one of them at once.
--
-- What replaces the plaintext:
--
--   * `value_encrypted` — AES-256-GCM, authenticated, with a per-value IV. Readable only by an
--     application holding IDENTIFIER_ENCRYPTION_KEY, which lives in a secrets manager rather than
--     beside the data.
--   * `value_fingerprint` — HMAC-SHA256 under a key derived from the same secret. This is what the
--     uniqueness index and every lookup use. It is deliberately **not** a bare hash: a PAN is ten
--     characters with a published structure, so a plain SHA-256 column could be enumerated offline
--     in minutes and would be plaintext wearing a hat.
--   * `value_masked` — what a screen shows by default. Enough to recognise, never enough to reuse.
--
-- Existing rows are dropped rather than migrated. There are only development records at this point,
-- and keeping plaintext around "temporarily" is how it survives to production. A deployment with
-- real data would re-enter the numbers through the form, which encrypts them.
-- =============================================================================

-- Nothing here is recoverable without the key, so clear the plaintext era entirely.
DELETE FROM counterparty_identifier_checks;
DELETE FROM counterparty_identifiers;

DROP INDEX IF EXISTS idx_identifier_unique_holder;
DROP INDEX IF EXISTS idx_identifier_lookup;

ALTER TABLE counterparty_identifiers
    DROP COLUMN value_raw,
    DROP COLUMN value_normalized,
    ADD COLUMN value_encrypted TEXT NOT NULL,
    ADD COLUMN value_fingerprint CHAR(64) NOT NULL CHECK (value_fingerprint ~ '^[0-9a-f]{64}$'),
    ADD COLUMN value_masked TEXT NOT NULL;

-- Uniqueness now rides the fingerprint: the same registration cannot be held by two counterparties,
-- and finding out requires the key.
CREATE UNIQUE INDEX idx_identifier_unique_holder
    ON counterparty_identifiers (kind, value_fingerprint)
    WHERE is_valid AND kind IN ('gstin', 'pan', 'cin', 'lei', 'ein', 'duns');

CREATE INDEX idx_identifier_lookup ON counterparty_identifiers (kind, value_fingerprint);

COMMENT ON COLUMN counterparty_identifiers.value_encrypted IS
    'AES-256-GCM envelope: version.iv.tag.ciphertext. Needs IDENTIFIER_ENCRYPTION_KEY to read.';
COMMENT ON COLUMN counterparty_identifiers.value_fingerprint IS
    'Keyed HMAC-SHA256 for lookup and uniqueness. Keyed, not a bare hash: a PAN''s key space is '
    'small enough that an unkeyed digest would be trivially reversible.';
COMMENT ON COLUMN counterparty_identifiers.value_masked IS
    'What a screen shows by default — enough to recognise, never enough to reuse.';

-- The check log keeps no value at all. It records that a check happened and what it concluded;
-- the number itself lives in one place, encrypted.
ALTER TABLE counterparty_identifier_checks
    DROP COLUMN value_normalized,
    ADD COLUMN value_fingerprint CHAR(64) NOT NULL CHECK (value_fingerprint ~ '^[0-9a-f]{64}$');

-- -----------------------------------------------------------------------------
-- Reading a full identifier is an event worth recording.
-- -----------------------------------------------------------------------------
CREATE TABLE identifier_reveals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    identifier_id UUID NOT NULL REFERENCES counterparty_identifiers(id) ON DELETE CASCADE,
    /** Who asked. Never blank: an unattributable reveal is the thing this table exists to prevent. */
    revealed_by TEXT NOT NULL CHECK (length(btrim(revealed_by)) > 0),
    /** Why. Required, so a pattern of reveals can be reviewed later. */
    reason TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
    revealed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_identifier_reveals_recent ON identifier_reveals (revealed_at DESC);
CREATE INDEX idx_identifier_reveals_who ON identifier_reveals (revealed_by, revealed_at DESC);

COMMENT ON TABLE identifier_reveals IS
    'Every time a full statutory number is read back. Masking is the default; seeing the whole '
    'value is a deliberate act, attributable and reviewable.';

CREATE FUNCTION reject_reveal_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' AND NOT EXISTS (
        SELECT 1 FROM counterparty_identifiers WHERE id = OLD.identifier_id
    ) THEN
        RETURN OLD; -- cascade from the identifier being deleted
    END IF;
    RAISE EXCEPTION 'identifier_reveals is append-only: a record of who read a number cannot be edited or removed'
        USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER trg_identifier_reveals_append_only
    BEFORE UPDATE OR DELETE ON identifier_reveals
    FOR EACH ROW EXECUTE FUNCTION reject_reveal_mutation();
