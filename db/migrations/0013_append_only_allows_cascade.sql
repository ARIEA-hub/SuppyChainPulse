-- =============================================================================
-- 0013_append_only_allows_cascade.sql — append-only must not mean undeletable parents
--
-- 0008 and 0011 made screening results and verifications append-only, which is right: a screening
-- result is evidence of what was checked at a point in time, and a verdict records what a model
-- concluded. Neither should be quietly edited or removed.
--
-- But the triggers refused EVERY delete, including the cascade fired when the parent row goes. The
-- effect was worse than the intent:
--
--   * a contractor could never be deleted at all, because `ON DELETE CASCADE` on
--     contractor_screening_results raised instead of cascading. That breaks `npm run seed:demo` on
--     its second run, and more seriously it makes an erasure request impossible to honour;
--   * the same trap sat in match_verifications, where deleting a matched_opportunity would fail as
--     soon as any verdict existed for it.
--
-- The integration tests missed it because they reset with TRUNCATE ... CASCADE, which does not fire
-- row-level triggers. The demo seed uses DELETE, and found it the first time it ran twice.
--
-- The fix distinguishes the two cases by asking whether the parent still exists. During a cascade
-- Postgres deletes the parent first, so the parent row is already gone when the child trigger runs;
-- a direct DELETE leaves it in place. Updates stay forbidden outright, which is the part that
-- actually protects the evidence.
-- =============================================================================

CREATE OR REPLACE FUNCTION reject_screening_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        -- Cascade from a deleted contractor: the evidence goes with the subject it concerns.
        IF NOT EXISTS (SELECT 1 FROM contractors WHERE id = OLD.contractor_id) THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION
            'contractor_screening_results is append-only: screening result % is evidence of what was '
            'checked at a point in time. Record a new result instead of deleting this one.', OLD.id
            USING ERRCODE = '23514';
    END IF;

    RAISE EXCEPTION
        'contractor_screening_results is append-only: screening result % cannot be edited. Record a '
        'new result instead.', OLD.id
        USING ERRCODE = '23514';
END;
$$;

CREATE OR REPLACE FUNCTION reject_verification_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        -- Cascade from a deleted match: a verdict about a match that no longer exists has no subject.
        IF NOT EXISTS (SELECT 1 FROM matched_opportunities WHERE id = OLD.match_id) THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION
            'match_verifications is append-only: verification % records what a model concluded at a '
            'point in time. Add a new verification instead of deleting this one.', OLD.id
            USING ERRCODE = '23514';
    END IF;

    RAISE EXCEPTION
        'match_verifications is append-only: verification % cannot be edited. Add a new verification '
        'instead.', OLD.id
        USING ERRCODE = '23514';
END;
$$;
