/**
 * The learning loop.
 *
 *   npm run learn -- --mistakes [--open]                 list the mistake log
 *   npm run learn -- --record --area=x --what="…" --reason="…" --counter="…" [--guard="tests/…"] --by=name
 *   npm run learn -- --guard=<id> --test="tests/…"       close an open entry by naming its guard
 *   npm run learn -- --readiness                         is there enough labelled data to personalise?
 */
import { closePool, getPool } from "@/lib/db/pool";
import { guardMistake, listMistakes, loadDecisions, readiness, recordMistake, MIN_LABELS_PER_CLASS } from "@/lib/learning/learning";

const arg = (name: string): string | undefined => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const has = (name: string): boolean => process.argv.includes(`--${name}`);

async function main(): Promise<number> {
  const pool = getPool();

  if (has("record")) {
    const [area, what, reason, counter, by] = [arg("area"), arg("what"), arg("reason"), arg("counter"), arg("by")];
    if (!area || !what || !reason || !counter || !by) {
      console.error("--record needs --area, --what, --reason, --counter and --by. A mistake without a reason is not yet learned from.");
      return 1;
    }
    const id = await recordMistake(pool, { area, whatHappened: what, reason, countermeasure: counter, guard: arg("guard"), recordedBy: by });
    console.log(`Recorded ${id}${arg("guard") ? "" : " (open: name a guard to close it)"}.`);
    return 0;
  }
  if (arg("guard") !== undefined) {
    await guardMistake(pool, arg("guard")!, arg("test") ?? "");
    console.log("Guard recorded.");
    return 0;
  }
  if (has("mistakes")) {
    const entries = await listMistakes(pool, has("open") ? "open" : undefined);
    for (const entry of entries) {
      console.log(`[${entry.status}] ${entry.recordedAt} ${entry.area}: ${entry.whatHappened}\n    why: ${entry.reason}\n    fix: ${entry.countermeasure}\n    guard: ${entry.guard ?? "NONE YET"}`);
    }
    if (entries.length === 0) console.log("No entries.");
    return 0;
  }
  if (has("readiness")) {
    const report = readiness(await loadDecisions(pool));
    for (const kind of report) {
      console.log(`${kind.decisionKind}: ${kind.total} decision(s); ${kind.automated} by the system (not labels), ${kind.noReason} with no reason, ${kind.eligible} usable as labels.`);
      console.log(kind.ready ? "    ready to estimate a personal prior." : `    not ready: ${kind.blockers.join("; ")}.`);
    }
    console.log(`\nA label needs a human decision and a written reason. ${MIN_LABELS_PER_CLASS} per outcome before a prior is worth estimating.`);
    return 0;
  }
  console.error("Use --mistakes, --record, --guard=<id> --test=<…> or --readiness.");
  return 1;
}

main()
  .then((code) => closePool().then(() => process.exit(code)))
  .catch(async (error) => {
    console.error(error instanceof Error ? error.message : error);
    await closePool().catch(() => undefined);
    process.exit(1);
  });
