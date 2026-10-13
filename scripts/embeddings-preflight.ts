/**
 * npm run embeddings:preflight
 *
 * What a live embedding run would do and what it would cost, before spending anything. Calls no API:
 * it reads the database, profiles the stale rows exactly as the re-embedding runner would, and prices
 * the result from the published rate.
 *
 * Reports:
 *   1. whether an API key is configured (presence only — the value is never read or printed);
 *   2. the embedding space every stored vector currently belongs to;
 *   3. rows needing re-embedding, with estimated tokens and cost;
 *   4. the cost of calibrating the golden set;
 *   5. the commands to run, in order.
 */
import { closePool, getPool } from "@/lib/db/pool";
import { describeCost, estimateCost, addTokens, ZERO_TOKENS } from "@/lib/embeddings/estimate";
import { loadEmbeddingConfig } from "@/lib/embeddings/provider";
import { embeddingSpaceReport, isUniform } from "@/lib/embeddings/provenance";
import { reembedAll } from "@/lib/ingestion/reembed";
import { GOLDEN_TRADE_PAIRS } from "@/lib/pipeline/golden-trade-pairs";
import { estimateGoldenTokens } from "@/lib/pipeline/calibration-run";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { consoleLogger } from "@/lib/logger";
import { silentLogger } from "@/lib/logger";

async function main(): Promise<void> {
  const embedding = loadEmbeddingConfig();
  const pipeline = loadPipelineConfig();
  const space = { model: embedding.model, canonicalWeight: embedding.canonicalWeight };
  const pool = getPool();

  console.log("=== 1. Credentials ===");
  console.log(`OPENAI_API_KEY: ${embedding.apiKey ? "configured" : "NOT configured — a live run would fail"}`);
  console.log(`Target space:   ${space.model} at canonical weight ${space.canonicalWeight}`);
  if (space.model === "synthetic-demo") {
    console.log("NOTE: synthetic-demo is the offline demo space. Real embeddings are never written under it.");
  }

  console.log("\n=== 2. Stored vectors by embedding space ===");
  const before = await embeddingSpaceReport(pool, space);
  console.table(
    before.map((row) => ({
      table: row.table,
      model: row.model ?? "(none — legacy/unknown)",
      weight: row.canonicalWeight ?? "",
      rows: row.rows,
      inTargetSpace: row.current ? "yes" : "NO",
    })),
  );
  console.log(isUniform(before) ? "Every vector is already in the target space." : "Some vectors are outside it.");

  console.log("\n=== 3. Re-embedding (npm run embeddings:reembed) ===");
  const reports = await reembedAll(
    { pool, model: space.model, canonicalWeight: space.canonicalWeight, logger: silentLogger },
    { dryRun: true },
  );
  let total = ZERO_TOKENS;
  for (const report of reports) total = addTokens(total, report.estimatedTokens);
  console.table(
    reports.map((report) => ({
      target: report.target,
      staleRows: report.stale,
      tradeChanges: report.tradeChanges,
      unprofilable: report.failed.length,
      estimatedTokens: report.estimatedTokens.upper,
    })),
  );
  for (const report of reports) {
    for (const failure of report.failed) console.log(`  ! ${report.target} ${failure.id}: ${failure.reason}`);
  }
  console.log(`Estimated cost: ${describeCost(estimateCost(total, space.model))}`);

  console.log("\n=== 4. Threshold calibration (npm run embeddings:calibrate -- --run) ===");
  const golden = estimateCost(estimateGoldenTokens(GOLDEN_TRADE_PAIRS), space.model);
  console.log(`${GOLDEN_TRADE_PAIRS.length} golden pairs, configured threshold ${pipeline.matchThreshold}`);
  console.log(`Estimated cost: ${describeCost(golden)}`);

  console.log("\n=== 5. Order to run ===");
  console.log("  1. npm run embeddings:reembed -- --dry-run     # confirm the counts above");
  console.log("  2. npm run embeddings:reembed                  # spends the amount in section 3");
  console.log("  3. npm run embeddings:calibrate -- --run       # spends the amount in section 4");
  console.log("Calibrating before re-embedding measures a space the matcher does not use.");
  console.log("\nEstimates are upper bounds from a character heuristic, not a tokeniser: see lib/embeddings/estimate.ts.");
}

main()
  .catch((error) => {
    consoleLogger.error("Preflight failed", { error: error instanceof Error ? error.message : error });
    process.exitCode = 1;
  })
  .finally(() => closePool());
