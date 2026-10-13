import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Pool } from "pg";
import { consoleLogger, type Logger } from "@/lib/logger";

/** Arbitrary constant key for pg_advisory_lock so concurrent deploys serialise instead of racing. */
const MIGRATION_LOCK_KEY = 7_262_026;

const MIGRATION_FILE = /^\d{4,}_[a-z0-9_]+\.sql$/;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

function checksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

/**
 * Apply every `NNNN_name.sql` in `dir` that has not run yet, in filename order.
 * Each file runs in its own transaction and is recorded with a checksum; an already-applied file whose
 * contents changed is an error (migrations are immutable once shipped — add a new file instead).
 */
export async function runMigrations(
  pool: Pool,
  dir: string,
  logger: Logger = consoleLogger,
): Promise<MigrationResult> {
  const files = (await readdir(dir)).filter((name) => MIGRATION_FILE.test(name)).sort();
  const client = await pool.connect();
  const result: MigrationResult = { applied: [], skipped: [] };

  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   TEXT PRIMARY KEY,
        checksum   TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query<{ filename: string; checksum: string }>(
      "SELECT filename, checksum FROM schema_migrations",
    );
    const applied = new Map(rows.map((row) => [row.filename, row.checksum]));

    for (const filename of files) {
      const sql = await readFile(path.join(dir, filename), "utf8");
      const digest = checksum(sql);
      const previous = applied.get(filename);

      if (previous !== undefined) {
        if (previous !== digest) {
          throw new Error(
            `Migration ${filename} was modified after being applied (checksum mismatch). ` +
              `Migrations are immutable — create a new numbered file instead.`,
          );
        }
        result.skipped.push(filename);
        continue;
      }

      logger.info(`Applying migration ${filename}`);
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)", [filename, digest]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${filename} failed: ${error instanceof Error ? error.message : String(error)}`, {
          cause: error,
        });
      }
      result.applied.push(filename);
    }
    return result;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}
