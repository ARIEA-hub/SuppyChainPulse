/**
 * Load real ports, chokepoints and daily throughput from IMF PortWatch.
 *
 *   npm run trade:load-ports                    # ports and chokepoints only (fast)
 *   npm run trade:load-ports -- --days=90       # also the last 90 days of daily activity
 *   npm run trade:load-ports -- --repoint       # point the demo trade nodes at real ports
 *
 * Public, free, no key. The reference layers are small; daily activity is roughly 5.85 million rows
 * since 2019, so it is fetched by window rather than wholesale.
 */
import { closePool, getPool } from "@/lib/db/pool";
import { consoleLogger } from "@/lib/logger";
import {
  repointTradeNodes,
  upsertChokepoints,
  upsertChokepointTransits,
  upsertPortActivity,
  upsertPorts,
  withTransaction,
  type NodeMapping,
} from "@/lib/trade/port-ingest";
import {
  fetchChokepoints,
  fetchChokepointTransits,
  fetchPortActivity,
  fetchPorts,
} from "@/lib/trade/portwatch";

/**
 * The demo nodes, and the real ports they were standing in for.
 *
 * Chosen to preserve the corridor the arbitrage demo describes — an India to US east-coast route
 * with Mexican and Emirati transhipment options — so the route economics keep their shape while the
 * places become real.
 */
const DEMO_NODE_MAPPINGS: NodeMapping[] = [
  { nodeName: "Demo Mumbai Works", portNameLike: "Nhava Sheva", countryCode: "IND", newName: "Nhava Sheva (JNPT)" },
  { nodeName: "Demo Monterrey FTZ", portNameLike: "Manzanillo", countryCode: "MEX", newName: "Manzanillo" },
  { nodeName: "Demo Jebel Ali FTZ", portNameLike: "Jebel Ali", countryCode: "ARE", newName: "Jebel Ali" },
  { nodeName: "Demo Houston Terminal", portNameLike: "Houston", countryCode: "USA", newName: "Houston" },
];

function flag(name: string): string | undefined {
  return process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
}

function sinceDate(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

async function main(): Promise<void> {
  const pool = getPool();
  const days = Number(flag("days") ?? 0);
  const repoint = process.argv.includes("--repoint");

  console.log("Fetching the port and chokepoint reference layers…");
  const [ports, chokepoints] = await Promise.all([
    fetchPorts({ onPage: (count) => process.stdout.write(`\r  ports: ${count}`) }),
    fetchChokepoints(),
  ]);
  process.stdout.write("\n");

  const reference = await withTransaction(pool, async (client) => ({
    ports: await upsertPorts(client, ports),
    chokepoints: await upsertChokepoints(client, chokepoints),
  }));

  console.table([
    { layer: "ports", loaded: reference.ports },
    { layer: "chokepoints", loaded: reference.chokepoints },
  ]);

  if (days > 0) {
    const since = sinceDate(days);
    console.log(`\nFetching daily activity since ${since} (this is the large one)…`);

    // Fetched and written one window at a time, for two reasons. Offset paging fails outright once
    // a result set grows large — a 30-day window across 2,065 ports is about 62,000 rows, and the
    // service rejected it at roughly 57,000 with "Invalid query parameters" — and holding a year in
    // memory to write in one transaction is its own problem. Seven days is about 14,000 rows,
    // comfortably inside the limit, and each window commits before the next is fetched.
    const windowDays = Number(flag("window") ?? 7);
    const failures: Array<{ from: string; to: string; reason: string }> = [];
    let portDays = 0;

    for (let start = days; start > 0; start -= windowDays) {
      const from = sinceDate(start);
      const to = sinceDate(Math.max(start - windowDays, 0));
      try {
        const slice = await fetchPortActivity(from, {
          until: to,
          onPage: (count) => process.stdout.write(`
  ${from} to ${to}: ${count}   `),
        });
        portDays += await withTransaction(pool, (client) => upsertPortActivity(client, slice));
      } catch (error) {
        // One bad window must not discard the rest of the year. Record it, carry on, and report it
        // at the end — writes are idempotent, so a reported gap is refetched by re-running.
        failures.push({ from, to, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    process.stdout.write("\n");

    if (failures.length > 0) {
      console.log(`${failures.length} window(s) failed and were skipped:`);
      console.table(failures);
      console.log("Re-run to fill them; writes are idempotent. A smaller --window= may help.");
      process.exitCode = 1;
    }


    const transits = await fetchChokepointTransits(since);
    const observations = {
      portDays,
      chokepointDays: await withTransaction(pool, (client) => upsertChokepointTransits(client, transits)),
    };

    console.table([
      { observation: "port-days", rows: observations.portDays },
      { observation: "chokepoint-days", rows: observations.chokepointDays },
    ]);
  }

  if (repoint) {
    console.log("\nPointing the demo trade nodes at real ports…");
    const results = await withTransaction(pool, (client) =>
      repointTradeNodes(client, DEMO_NODE_MAPPINGS, consoleLogger),
    );
    console.table(
      results.map((result) => ({
        node: result.nodeName,
        realPort: result.matchedPort ?? "NO MATCH — left as it was",
        locode: result.locode ?? "",
        position:
          result.latitude === null ? "" : `${result.latitude.toFixed(4)}, ${result.longitude?.toFixed(4)}`,
      })),
    );
  }

  console.log("\nSource: IMF PortWatch (portwatch.imf.org), public domain, AIS-derived.");
}

main()
  .catch((error) => {
    consoleLogger.error("Port load failed", { error: error instanceof Error ? error.message : error });
    process.exitCode = 1;
  })
  .finally(() => closePool());
