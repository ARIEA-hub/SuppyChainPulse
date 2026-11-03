/**
 * Has anything stopped working that nobody has been told about?
 *
 *   npm run ops:health                    # human-readable
 *   npm run --silent ops:health -- --json # for a monitor; --silent drops npm's own "> script" banner,
 *                                         # which would otherwise precede the JSON and break parsing
 *
 * Exit code, in the Nagios convention so any monitor already understands it:
 *
 *   0  everything checked is fine
 *   1  something needs a person (a source not polled in days, an email stuck, complaints rising)
 *   2  blocked: stop sending (complaint or bounce rate at the line a mailbox provider throttles at)
 *   3  could not check: at least one check did not run, and nothing is known to be blocked
 *
 * "Could not check" is its own code and is never folded into 0. A monitor that is down, or a
 * database that cannot be reached, must not look like a healthy system — which is why an unreachable
 * database exits 3 here rather than crashing, and why every check that fails reports itself instead
 * of vanishing from the list.
 *
 * Narrow by design. This surfaces failures that are silent; the gates that block outreach already
 * say so loudly, in words, on the operations page.
 */
import { closePool, getPool } from "@/lib/db/pool";
import {
  describeFinding,
  exitCodeFor,
  HEALTH_EXIT,
  loadHealthConfig,
  runHealthChecks,
  type HealthFinding,
} from "@/lib/operations/health";

const has = (name: string): boolean => process.argv.includes(`--${name}`);

const MARK: Record<HealthFinding["status"], string> = {
  ok: "ok            ",
  no_data: "no data       ",
  attention: "ATTENTION     ",
  blocked: "BLOCKED       ",
  could_not_check: "COULD NOT CHECK",
};

async function main(): Promise<void> {
  const config = loadHealthConfig();
  const findings = await runHealthChecks(getPool(), config);
  const code = exitCodeFor(findings);

  if (has("json")) {
    console.log(JSON.stringify({ exitCode: code, checkedAt: new Date().toISOString(), config, findings }, null, 2));
    process.exitCode = code;
    return;
  }

  console.log("");
  for (const finding of findings) {
    const technical = describeFinding(finding).technical;
    console.log(`${MARK[finding.status]}  ${technical.title}`);
    console.log(`                 ${technical.detail}`);
    if (technical.action !== null && finding.status !== "ok" && finding.status !== "no_data") {
      console.log(`                 -> ${technical.action}`);
    }
    if (technical.command !== undefined && finding.status !== "ok" && finding.status !== "no_data") {
      console.log(`                 $ ${technical.command}`);
    }
    console.log("");
  }

  const worst =
    code === HEALTH_EXIT.blocked
      ? "BLOCKED"
      : code === HEALTH_EXIT.couldNotCheck
        ? "COULD NOT CHECK (at least one check did not run; nothing known to be blocked)"
        : code === HEALTH_EXIT.attention
          ? "NEEDS ATTENTION"
          : "OK";
  console.log(`${findings.length} checks: ${worst}  (exit ${code})\n`);
  process.exitCode = code;
}

main()
  .catch((error: unknown) => {
    // Cannot even start — a bad setting, an unusable connection string. That is "unknown", not "fine".
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = HEALTH_EXIT.couldNotCheck;
  })
  .finally(closePool);
