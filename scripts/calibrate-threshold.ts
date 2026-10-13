/**
 * Validate (or overturn) VECTOR_MATCH_THRESHOLD against the golden dataset.
 *
 *   npm run embeddings:calibrate                # estimate the cost; calls nothing, spends nothing
 *   npm run embeddings:calibrate -- --run       # embed the golden set with the production model (BILLS)
 *   npm run embeddings:calibrate -- --fake      # offline smoke test with the synthetic provider
 *   npm run embeddings:calibrate -- --run --tolerance=0.02
 *   npm run embeddings:calibrate -- --run --record     # also write a `proposed` row to the ledger
 *
 * Writes a JSON report to data/calibration/ and exits non-zero when the configured threshold is more
 * than `--tolerance` F1 below the optimum on these scores, i.e. when it should be changed.
 *
 * Run this AFTER `npm run embeddings:reembed`: the threshold belongs to one embedding space, and
 * calibrating in a different one from the matcher's would be measuring the wrong thing.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { closePool, getPool } from "@/lib/db/pool";
import { recordProposedCalibration } from "@/lib/pipeline/calibrations";
import { describeCost, estimateCost } from "@/lib/embeddings/estimate";
import { createDefaultEmbeddingProvider, loadEmbeddingConfig } from "@/lib/embeddings/provider";
import { createSyntheticEmbeddingProvider } from "@/lib/embeddings/synthetic";
import { GOLDEN_TRADE_PAIRS } from "@/lib/pipeline/golden-trade-pairs";
import {
  buildCalibrationReport,
  DEFAULT_F1_TOLERANCE,
  estimateGoldenTokens,
  scoreGoldenPairs,
} from "@/lib/pipeline/calibration-run";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { consoleLogger } from "@/lib/logger";

const OUT_DIR = path.resolve(process.cwd(), "data", "calibration");

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const fake = argv.includes("--fake");
  const run = argv.includes("--run");
  const flagValue = (name: string) => argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
  const tolerance = Number(flagValue("tolerance") ?? DEFAULT_F1_TOLERANCE);
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1) throw new Error("--tolerance must be in [0, 1]");

  const embedding = loadEmbeddingConfig();
  const pipeline = loadPipelineConfig();
  const tokens = estimateGoldenTokens(GOLDEN_TRADE_PAIRS);
  const cost = estimateCost(tokens, embedding.model);

  console.log(`Golden pairs: ${GOLDEN_TRADE_PAIRS.length}`);
  console.log(`Configured threshold: ${pipeline.matchThreshold} (VECTOR_MATCH_THRESHOLD)`);
  console.log(`Embedding space: ${embedding.model} at canonical weight ${embedding.canonicalWeight}`);
  console.log(`Estimated cost of a --run: ${describeCost(cost)}`);

  if (!fake && !run) {
    console.log("\nNothing was sent. Re-run with --run to embed and calibrate, or --fake for an offline smoke test.");
    return;
  }

  const provider = fake ? createSyntheticEmbeddingProvider() : createDefaultEmbeddingProvider(embedding);
  if (fake) {
    console.log("\n--fake: synthetic provider. Proves the harness runs; its scores mean nothing semantically.");
  }

  const scored = await scoreGoldenPairs(provider, embedding.canonicalWeight, GOLDEN_TRADE_PAIRS, pipeline.matchThreshold);
  const report = buildCalibrationReport(scored, {
    model: provider.model,
    canonicalWeight: embedding.canonicalWeight,
    configuredThreshold: pipeline.matchThreshold,
    tolerance,
  });

  console.log("\nAt the configured threshold:");
  console.table([
    {
      threshold: report.configuredThreshold,
      precision: percent(report.configured.precision),
      recall: percent(report.configured.recall),
      f1: report.configured.f1.toFixed(3),
      falsePositives: report.configured.falsePositives,
      falseNegatives: report.configured.falseNegatives,
    },
    {
      threshold: `${report.optimum.threshold.toFixed(4)} (optimum)`,
      precision: percent(report.optimum.precision),
      recall: percent(report.optimum.recall),
      f1: report.optimum.f1.toFixed(3),
      falsePositives: report.optimum.falsePositives,
      falseNegatives: report.optimum.falseNegatives,
    },
  ]);
  console.log(
    `Optimal band: (${report.optimum.lowerExclusive.toFixed(4)}, ${report.optimum.upperInclusive.toFixed(4)}]  ` +
      `| hard pairs only: F1 ${report.configuredOnHardPairs.f1.toFixed(3)}`,
  );
  console.log(
    `Separation: highest negative ${report.separation.highestNegative?.score.toFixed(4)} (${report.separation.highestNegative?.id}), ` +
      `lowest positive ${report.separation.lowestPositive?.score.toFixed(4)} (${report.separation.lowestPositive?.id})`,
  );

  const wrong = report.scores.filter((pair) => !pair.correct);
  if (wrong.length > 0) {
    console.log("\nMisclassified at the configured threshold:");
    console.table(wrong.map((pair) => ({ id: pair.id, score: pair.score.toFixed(4), labelled: pair.match ? "match" : "no match", difficulty: pair.difficulty })));
  }

  await mkdir(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `calibration-${report.generatedAt.replace(/[:.]/g, "-")}.json`);
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`\nVerdict: ${report.verdict.toUpperCase()} — report written to ${path.relative(process.cwd(), file)}`);

  // The ledger entry is a PROPOSAL. Promotion is a separate, named decision: npm run calibrations.
  if (argv.includes("--record")) {
    const record = await recordProposedCalibration(getPool(), report, { note: flagValue("note") });
    console.log(
      `Recorded calibration ${record.id} as "proposed". Approve it with:
` +
        `  npm run calibrations -- --approve=${record.id} --by="your name"`,
    );
  }

  if (report.verdict === "recalibrate") {
    console.log(
      `Set VECTOR_MATCH_THRESHOLD=${report.optimum.threshold.toFixed(4)} (and DEFAULT_VECTOR_MATCH_THRESHOLD in ` +
        "lib/pipeline/config.ts), then re-run to confirm.",
    );
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    consoleLogger.error("Calibration failed", { error: error instanceof Error ? error.message : error });
    process.exitCode = 1;
  })
  // The pool is only opened by --record; closing an unopened pool is a no-op.
  .finally(() => closePool());
