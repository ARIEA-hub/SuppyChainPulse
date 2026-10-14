/**
 * Load the denied-party lists into the local cache.
 *
 *   npm run compliance:load-lists              # fetch and install the current OFAC SDN list
 *   npm run compliance:load-lists -- --dry-run # parse and report, write nothing
 *   npm run compliance:load-lists -- --from=./dir  # use SDN.CSV and ALT.CSV already on disk
 *
 * The files are OFAC's published flat exports: public, free, no key. Installing a snapshot
 * invalidates every earlier clear screening result by design, so the run ends by telling you how
 * many contractors now need re-screening — nothing can be contacted until they are.
 */
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { closePool, getPool } from "@/lib/db/pool";
import { screeningPosture } from "@/lib/compliance/sanctions-gate";
import {
  fetchPublishedFile,
  ingestOfacSdn,
  loadOfacFromSource,
  OFAC_ALT_URL,
  OFAC_SDN_URL,
  type FetchedFile,
} from "@/lib/compliance/list-ingest";
import { buildOfacParties } from "@/lib/compliance/ofac";
import { consoleLogger } from "@/lib/logger";

function flag(name: string): string | undefined {
  return process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
}

async function fromDirectory(directory: string): Promise<{ sdn: FetchedFile; alt: FetchedFile }> {
  const read = async (file: string, url: string): Promise<FetchedFile> => {
    const text = await readFile(path.join(directory, file), "utf8");
    return { text, sha256: createHash("sha256").update(text, "utf8").digest("hex"), publishedAt: null, url };
  };
  return { sdn: await read("SDN.CSV", OFAC_SDN_URL), alt: await read("ALT.CSV", OFAC_ALT_URL) };
}

async function main(): Promise<void> {
  const directory = flag("from");
  const dryRun = process.argv.includes("--dry-run");

  const files = directory
    ? await fromDirectory(directory)
    : { sdn: await fetchPublishedFile(OFAC_SDN_URL), alt: await fetchPublishedFile(OFAC_ALT_URL) };

  if (dryRun) {
    const parties = buildOfacParties(files.sdn.text, files.alt.text);
    const identifiers = parties.reduce((total, party) => total + party.identifiers.length, 0);
    const names = parties.reduce((total, party) => total + party.names.length, 0);
    console.log("Dry run — nothing written.");
    console.table([
      {
        parties: parties.length,
        names,
        identifiers,
        published: files.sdn.publishedAt?.toISOString().slice(0, 10) ?? "unknown",
      },
    ]);
    console.table(
      Object.entries(
        parties.reduce<Record<string, number>>((counts, party) => {
          counts[party.partyType] = (counts[party.partyType] ?? 0) + 1;
          return counts;
        }, {}),
      ).map(([partyType, count]) => ({ partyType, count })),
    );
    return;
  }

  const pool = getPool();
  const result = directory
    ? await ingestOfacSdn(pool, { ...files, note: `loaded from ${directory}` })
    : await loadOfacFromSource(pool);

  console.log(`Installed OFAC SDN snapshot ${result.snapshotId}`);
  console.table([
    {
      parties: result.parties,
      names: result.names,
      identifiers: result.identifiers,
      published: result.publishedAt.toISOString().slice(0, 10),
      superseded: result.supersededSnapshotId ?? "none",
    },
  ]);

  // Installing a list invalidates every earlier clearance. Say so, with the number.
  const posture = await screeningPosture(pool);
  console.log(
    `\n${posture.activeContractors} active contractor(s); ${posture.clearedContractors} currently cleared.`,
  );
  if (posture.clearedContractors < posture.activeContractors) {
    console.log("Everyone screened before this load must be screened again before any outreach:");
    console.log("  npm run compliance:screen -- --stale");
  }
}

main()
  .catch((error) => {
    consoleLogger.error("Sanctions list load failed", { error: error instanceof Error ? error.message : error });
    process.exitCode = 1;
  })
  .finally(() => closePool());
