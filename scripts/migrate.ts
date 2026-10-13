import path from "node:path";
import { closePool, getPool } from "@/lib/db/pool";
import { runMigrations } from "@/lib/db/migrate";
import { consoleLogger } from "@/lib/logger";

async function main(): Promise<void> {
  const dir = path.resolve(process.cwd(), "db", "migrations");
  const { applied, skipped } = await runMigrations(getPool(), dir);
  consoleLogger.info("Migrations complete", { applied, alreadyApplied: skipped.length });
}

main()
  .catch((error) => {
    consoleLogger.error("Migration failed", { error });
    process.exitCode = 1;
  })
  .finally(() => closePool());
