/**
 * The calibration ledger from the command line: see sweeps, promote one, reject one.
 *
 *   npm run calibrations                                   # the ledger, newest first, plus drift
 *   npm run calibrations -- --approve=<id> --by="Amit S." --note="validated on live embeddings"
 *   npm run calibrations -- --reject=<id> --by="Amit S." --note="golden set needs more hard negatives"
 *
 * Approval is the one deliberate act in the threshold's life. It requires a named approver because
 * it changes who the system contacts, and the ledger is what answers "why is the threshold this
 * number" months later. Nothing promotes a calibration automatically.
 *
 * `drift` compares the approved threshold with VECTOR_MATCH_THRESHOLD as configured. A drift means
 * the environment variable was edited without going through the ledger — which is exactly what the
 * ledger exists to make visible.
 */
import { closePool, getPool } from "@/lib/db/pool";
import { consoleLogger } from "@/lib/logger";
import {
  approveCalibration,
  calibrationDrift,
  listCalibrations,
  rejectCalibration,
} from "@/lib/pipeline/calibrations";
import { loadPipelineConfig } from "@/lib/pipeline/config";

function flag(name: string): string | undefined {
  return process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
}

async function main(): Promise<void> {
  const pool = getPool();
  const config = loadPipelineConfig();
  const approveId = flag("approve");
  const rejectId = flag("reject");
  const by = flag("by");
  const note = flag("note");

  if (approveId || rejectId) {
    if (!by) throw new Error('--approve/--reject require --by="who decided": a threshold change is accountable');
    const record = approveId
      ? await approveCalibration(pool, approveId, by, note)
      : await rejectCalibration(pool, rejectId as string, by, note);
    console.log(
      `${record.status.toUpperCase()} calibration ${record.id}: threshold ${record.configuredThreshold} ` +
        `(F1 ${record.configuredF1}) in ${record.embeddingModel} at weight ${record.embeddingCanonicalWeight}`,
    );
    if (record.status === "approved" && Math.abs(record.configuredThreshold - config.matchThreshold) > 1e-9) {
      console.log(
        `NOTE: VECTOR_MATCH_THRESHOLD is ${config.matchThreshold} but the approved calibration is ` +
          `${record.configuredThreshold}. Set the environment variable to match, or matching will not do what the ledger says.`,
      );
      process.exitCode = 1;
    }
    return;
  }

  const records = await listCalibrations(pool, { limit: Number(flag("limit") ?? 20) });
  if (records.length === 0) {
    console.log("No calibration has ever been recorded.");
    console.log("Run: npm run embeddings:calibrate -- --run --record");
  } else {
    console.table(
      records.map((record) => ({
        id: record.id.slice(0, 8),
        created: record.createdAt.toISOString().slice(0, 16),
        space: `${record.embeddingModel}@${record.embeddingCanonicalWeight}`,
        threshold: record.configuredThreshold,
        f1: record.configuredF1,
        optimum: record.optimumThreshold,
        optimumF1: record.optimumF1,
        pairs: record.pairs,
        verdict: record.verdict,
        status: record.supersededAt ? "superseded" : record.status,
        approvedBy: record.approvedBy ?? "",
      })),
    );
  }

  const drift = await calibrationDrift(pool, config);
  console.log(`\nConfigured VECTOR_MATCH_THRESHOLD: ${config.matchThreshold}`);
  if (drift.status === "unvalidated") {
    console.log(
      `No approved calibration for ${config.embeddingSpace.model} at weight ${config.embeddingSpace.canonicalWeight}: ` +
        "the threshold in force has never been validated against the golden set.",
    );
    process.exitCode = 1;
  } else if (drift.status === "drifted") {
    console.log(
      `DRIFT: approved calibration ${drift.active?.id} was taken at threshold ${drift.active?.configuredThreshold}.`,
    );
    process.exitCode = 1;
  } else {
    console.log(`Aligned with approved calibration ${drift.active?.id} (approved by ${drift.active?.approvedBy}).`);
  }
}

main()
  .catch((error) => {
    consoleLogger.error("Calibration ledger command failed", { error: error instanceof Error ? error.message : error });
    process.exitCode = 1;
  })
  .finally(() => closePool());
