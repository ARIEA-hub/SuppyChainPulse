/**
 * Run the signal pipeline once, in-process, without Redis — for local debugging and one-off backfills.
 *
 *   npm run pipeline:run -- <signal-uuid>
 */
import { closePool } from "@/lib/db/pool";
import { consoleLogger } from "@/lib/logger";
import { executeSignalPipeline } from "@/lib/pipeline/matcher";

async function main(): Promise<void> {
  const signalId = process.argv[2];
  if (!signalId) throw new Error("Usage: npm run pipeline:run -- <signal-uuid>");
  const result = await executeSignalPipeline({ signalId });
  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((error) => {
    consoleLogger.error("Pipeline run failed", { error });
    process.exitCode = 1;
  })
  .finally(() => closePool());
