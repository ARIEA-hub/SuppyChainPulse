-- =============================================================================
-- 0025_job_heartbeats.sql — knowing that a scheduled job ran, and when it last did not
--
-- Polling a register and promoting what qualifies were commands a person ran. Scheduling them
-- (Phase 20) removes the person, and with the person goes the only thing that noticed when a poll
-- had quietly stopped working: nobody types the command, so nobody sees it fail. A job that dies at
-- 03:00 every night leaves exactly the same evidence as a job that never existed — nothing.
--
-- So every job writes a heartbeat, and a separate check reads it. Three facts per job, because they
-- answer three different questions and collapsing them hides the failure that matters:
--
--   last_attempt_at  did it try at all?            (a job that never attempts is not scheduled)
--   last_success_at  did it ever *work*?           (a job that always attempts and always fails)
--   last_error       why, the last time it failed  (what a person needs to fix it)
--
-- Staleness is judged from `last_success_at`, never `last_attempt_at`. A job failing every night
-- attempts every night, and a check reading attempts would call it healthy.
--
-- Mutable on purpose: this is current state, not history. The log lines the job writes are the
-- history; this row is what a dashboard or a CLI exit code reads without parsing them.
-- =============================================================================

CREATE TABLE job_heartbeats (
    /**
     * A stable name, namespaced by what it does: `poll:US_FEDERAL_REGISTER`, `auto-promote`,
     * `send-dry-run`. The source code is part of the name so one job per register is tracked and a
     * healthy poll of one cannot mask a dead poll of another.
     */
    job_name TEXT PRIMARY KEY CHECK (job_name ~ '^[A-Za-z][A-Za-z0-9:_.-]*$'),

    last_attempt_at TIMESTAMP WITH TIME ZONE,
    last_success_at TIMESTAMP WITH TIME ZONE,

    last_error TEXT,
    last_error_at TIMESTAMP WITH TIME ZONE,
    /**
     * Failures since the last success. Zero means the job's most recent run worked, whatever
     * `last_error` still says about the past — `last_error` is kept after recovery so a person can
     * see what went wrong, and this is what says whether it is still going wrong.
     */
    consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),

    /** What the last successful run did, as counts: fetched, inserted, promoted. Never contents. */
    last_detail JSONB,

    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT heartbeat_error_is_dated CHECK ((last_error IS NULL) = (last_error_at IS NULL))
);

COMMENT ON TABLE job_heartbeats IS
    'Current state of each scheduled job. Staleness is judged from last_success_at, not '
    'last_attempt_at: a job that fails every night attempts every night.';
