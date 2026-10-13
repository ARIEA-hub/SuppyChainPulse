/**
 * Canonicalise stored trade values with the full colloquial lexicon.
 *
 *   npm run trades:normalize -- --dry-run   # report what would change and what cannot be mapped
 *   npm run trades:normalize                # apply
 *
 * Run before migration 0005 when it reports unmapped trade values. Exits non-zero while any value
 * remains unmapped, because 0005 will refuse to apply until they are fixed or removed.
 */
import { closePool, getPool } from "@/lib/db/pool";
import { normalizeStoredTrades } from "@/lib/ingestion/trade-backfill";
import { consoleLogger } from "@/lib/logger";

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const report = await normalizeStoredTrades(getPool(), { dryRun });

  console.log(`${dryRun ? "Would change" : "Changed"} ${report.changed.length} value(s):`);
  for (const change of report.changed) {
    console.log(`  ${change.table}.${change.column} ${change.id}: ${JSON.stringify(change.from)} -> ${JSON.stringify(change.to)}`);
  }
  if (report.unmapped.length > 0) {
    console.log(`\n${report.unmapped.length} value(s) need a human decision:`);
    for (const item of report.unmapped) {
      console.log(`  ${item.table}.${item.column} ${item.id}: ${JSON.stringify(item.value)} — ${item.reason}`);
    }
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    consoleLogger.error("Trade normalisation failed", { error });
    process.exitCode = 1;
  })
  .finally(() => closePool());
