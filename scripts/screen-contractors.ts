/**
 * Denied-party screening from the command line.
 *
 *   npm run compliance:screen -- --posture                 # what is loaded, who is cleared, who is not
 *   npm run compliance:screen -- --stale                   # screen everyone the gate would currently refuse
 *   npm run compliance:screen -- --contractor=<uuid>       # screen one
 *   npm run compliance:screen -- --clear=<uuid> --by="Risk Ops: J. Okafor" --note="false positive, different firm"
 *
 * Screening runs entirely against the locally cached lists: nothing here contacts OFAC, the EU or
 * HMT. Loading those lists is an operations task with its own review (see the manual ingestion
 * spec), so a stale cache is reported rather than silently refreshed.
 *
 * Exit code is 1 when anything needs attention: a blocked or review contractor, a stale list, or a
 * list missing altogether. That makes it usable as a pre-dispatch check in a pipeline.
 */
import { closePool, getPool } from "@/lib/db/pool";
import {
  recordManualScreening,
  screenContractor,
  screenStaleContractors,
  screeningPosture,
} from "@/lib/compliance/sanctions-gate";
import { consoleLogger } from "@/lib/logger";

function flag(name: string): string | undefined {
  return process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
}

async function main(): Promise<void> {
  const pool = getPool();
  const contractorId = flag("contractor");
  const clearId = flag("clear");
  const blockId = flag("block");

  if (clearId || blockId) {
    const decidedBy = flag("by");
    const note = flag("note");
    if (!decidedBy || !note) {
      throw new Error("--clear/--block require --by=\"who decided\" and --note=\"why\": this is an accountable decision");
    }
    const id = await recordManualScreening(pool, {
      contractorId: (clearId ?? blockId) as string,
      decision: clearId ? "clear" : "blocked",
      decidedBy,
      note,
    });
    console.log(`Recorded ${clearId ? "clear" : "blocked"} screening ${id} for ${clearId ?? blockId}`);
    return;
  }

  if (contractorId) {
    const result = await screenContractor(pool, contractorId, { decidedBy: flag("by") ?? "cli" });
    console.log(`${result.contractorId}: ${result.decision.toUpperCase()} (screened as "${result.screenedName}")`);
    if (result.match) {
      console.log(
        `  matched ${result.match.partyName} [${result.match.listSource}] on ${result.match.basis}` +
          `${result.match.programs.length > 0 ? ` — programmes: ${result.match.programs.join(", ")}` : ""}`,
      );
    }
    if (result.snapshotIds.length === 0) {
      console.log("  WARNING: no sanctions list is loaded, so this result proves nothing. Load the lists first.");
      process.exitCode = 1;
    }
    return;
  }

  if (process.argv.includes("--stale")) {
    const results = await screenStaleContractors(pool, { decidedBy: "cli" });
    const counts = results.reduce<Record<string, number>>((acc, result) => {
      acc[result.decision] = (acc[result.decision] ?? 0) + 1;
      return acc;
    }, {});
    console.log(`Screened ${results.length} contractor(s):`, counts);
    for (const result of results.filter((item) => item.decision !== "clear")) {
      console.log(`  ! ${result.contractorId} ${result.decision}: ${result.match?.partyName ?? "(no party)"}`);
    }
    if ((counts.blocked ?? 0) + (counts.review ?? 0) > 0) process.exitCode = 1;
    return;
  }

  // Default: posture.
  const posture = await screeningPosture(pool);
  console.log("=== Lists loaded ===");
  if (posture.lists.length === 0) {
    console.log("NONE. Screening cannot clear anybody, so no outreach can be queued. Load the lists.");
    process.exitCode = 1;
  } else {
    console.table(
      posture.lists.map((list) => ({
        list: list.listSource,
        records: list.recordCount,
        publishedAt: list.publishedAt.toISOString().slice(0, 19),
        retrievedHoursAgo: list.ageHours,
        stale: posture.staleLists.includes(list.listSource) ? "YES" : "no",
      })),
    );
  }

  console.log("\n=== Contractors ===");
  console.table([
    {
      active: posture.activeContractors,
      cleared: posture.clearedContractors,
      blocked: posture.blockedContractors,
      review: posture.reviewContractors,
      neverScreened: posture.neverScreened,
      lapsed: posture.lapsed,
    },
  ]);

  // Exit 1 whenever anyone cannot pass the pre-dispatch gate, as the usage text says.
  if (
    posture.staleLists.length > 0 ||
    posture.blockedContractors > 0 ||
    posture.reviewContractors > 0 ||
    posture.neverScreened > 0 ||
    posture.lapsed > 0
  ) {
    process.exitCode = 1;
  }
  if (posture.neverScreened > 0) {
    console.log(`\n${posture.neverScreened} contractor(s) have never been screened and cannot be contacted.`);
    console.log("Run: npm run compliance:screen -- --stale");
  }
}

main()
  .catch((error) => {
    consoleLogger.error("Screening failed", { error: error instanceof Error ? error.message : error });
    process.exitCode = 1;
  })
  .finally(() => closePool());
