/**
 * Bring every stored vector into the configured embedding space.
 *
 *   npm run embeddings:reembed -- --dry-run            # report what is stale; no API calls
 *   npm run embeddings:reembed -- --force              # re-embed every row, not only stale ones
 *   npm run embeddings:reembed                         # re-embed contractors, signals, policies
 *   npm run embeddings:reembed -- --target=contractors --batch-size=50
 *   EMBEDDING_MODEL=synthetic-demo npm run embeddings:reembed -- --provider=synthetic   # offline, free
 *
 * Safe to interrupt and re-run: selection is by staleness, so it resumes where it stopped.
 * Exits non-zero if any row could not be profiled or the space is still not uniform afterwards.
 */
import { closePool, getPool } from "@/lib/db/pool";
import { createDefaultEmbeddingProvider, loadEmbeddingConfig } from "@/lib/embeddings/provider";
import { createSyntheticEmbeddingProvider, SYNTHETIC_MODEL } from "@/lib/embeddings/synthetic";
import { embeddingSpaceReport, isUniform, type SpaceReportRow } from "@/lib/embeddings/provenance";
import { reembedAll, REEMBED_TARGETS, type ReembedTarget } from "@/lib/ingestion/reembed";
import { consoleLogger } from "@/lib/logger";

function parseArgs(argv: string[]) {
  const flag = (name: string) => argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1];
  const target = flag("target") ?? "all";
  if (target !== "all" && !REEMBED_TARGETS.includes(target as ReembedTarget)) {
    throw new Error(`--target must be one of: all, ${REEMBED_TARGETS.join(", ")}`);
  }
  const batchSize = Number(flag("batch-size") ?? 100);
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("--batch-size must be a positive integer");
  // `--provider=synthetic` fills the demo space with deterministic offline vectors: no key, no bill, no
  // meaning. It is refused outside EMBEDDING_MODEL=synthetic-demo so it can never pollute a real space.
  const provider = flag("provider") ?? "openai";
  if (provider !== "openai" && provider !== "synthetic") throw new Error("--provider must be openai or synthetic");
  return {
    dryRun: argv.includes("--dry-run"),
    force: argv.includes("--force"),
    targets: target === "all" ? REEMBED_TARGETS : [target as ReembedTarget],
    batchSize,
    synthetic: provider === "synthetic",
  };
}

function printSpace(label: string, rows: SpaceReportRow[]): void {
  console.log(`\n${label}`);
  console.table(
    rows.map((row) => ({
      table: row.table,
      model: row.model ?? "(none — legacy/unknown)",
      weight: row.canonicalWeight ?? "",
      rows: row.rows,
      current: row.current ? "yes" : "NO",
    })),
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadEmbeddingConfig();
  const space = { model: config.model, canonicalWeight: config.canonicalWeight };
  if (args.synthetic && space.model !== SYNTHETIC_MODEL) {
    throw new Error(`--provider=synthetic requires EMBEDDING_MODEL=${SYNTHETIC_MODEL} (got "${space.model}")`);
  }
  const pool = getPool();

  printSpace(`Embedding space before (target: ${space.model}, weight ${space.canonicalWeight})`, await embeddingSpaceReport(pool, space));

  const reports = await reembedAll(
    {
      pool,
      embeddings: args.dryRun
        ? undefined
        : args.synthetic
          ? createSyntheticEmbeddingProvider(space.model)
          : createDefaultEmbeddingProvider(config),
      model: space.model,
      canonicalWeight: space.canonicalWeight,
    },
    { dryRun: args.dryRun, force: args.force, targets: args.targets, batchSize: args.batchSize },
  );

  console.log(args.dryRun ? "\nDry run — nothing written, no API calls:" : "\nResult:");
  console.table(
    reports.map((r) => ({ target: r.target, stale: r.stale, reembedded: r.reembedded, tradeChanges: r.tradeChanges, failed: r.failed.length })),
  );
  for (const report of reports) {
    for (const failure of report.failed) console.log(`  ! ${report.target} ${failure.id}: ${failure.reason}`);
  }

  if (!args.dryRun) {
    const after = await embeddingSpaceReport(pool, space);
    printSpace("Embedding space after", after);
    if (!isUniform(after)) process.exitCode = 1;
  }
  if (reports.some((report) => report.failed.length > 0)) process.exitCode = 1;
}

main()
  .catch((error) => {
    consoleLogger.error("Re-embedding failed", { error });
    process.exitCode = 1;
  })
  .finally(() => closePool());
