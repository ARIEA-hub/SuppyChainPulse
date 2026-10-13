/**
 * npm run boundaries:load [-- --dry-run] [-- --refresh]
 *
 * Downloads the official boundary archives named in lib/geo/boundaries.ts (cached in
 * data/boundaries/), and replaces the matching `jurisdiction_boundaries` rows in one transaction.
 *
 *   --dry-run   load and report (areas, vertex counts, contractors whose jurisdiction would change),
 *               then roll back.
 *   --refresh   download the archives again even if cached.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { BOUNDARY_TARGETS, loadBoundaries, openArchive, type LoadedArchive } from "@/lib/geo/boundaries";
import { closePool, getPool } from "@/lib/db/pool";
import { consoleLogger } from "@/lib/logger";

const CACHE_DIR = path.resolve(process.cwd(), "data", "boundaries");

async function fetchArchive(url: string, file: string, refresh: boolean): Promise<Buffer> {
  if (existsSync(file) && !refresh) return readFile(file);
  consoleLogger.info("Downloading boundary archive", { url });
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status} for ${url}`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (archive.readUInt32LE(0) !== 0x04034b50) throw new Error(`${url} did not return a ZIP archive`);
  await writeFile(file, archive);
  return archive;
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const refresh = process.argv.includes("--refresh");
  await mkdir(CACHE_DIR, { recursive: true });

  const archives = new Map<string, LoadedArchive>();
  for (const source of new Map(BOUNDARY_TARGETS.map((t) => [t.source.key, t.source])).values()) {
    const buffer = await fetchArchive(source.url, path.join(CACHE_DIR, `${source.key}.zip`), refresh);
    const archive = openArchive(source, buffer);
    archives.set(source.key, archive);
    consoleLogger.info("Read boundary archive", {
      source: source.key,
      records: archive.shapefile.records.length,
      megabytes: +(buffer.length / 1e6).toFixed(1),
      sha256: archive.sha256,
    });
  }

  const started = Date.now();
  const { reports, changes } = await loadBoundaries(getPool(), BOUNDARY_TARGETS, archives, { dryRun });
  for (const report of reports) consoleLogger.info("Boundary loaded", { ...report, areaKm2: Math.round(report.areaKm2) });
  consoleLogger.info(dryRun ? "Dry run: rolled back" : "Boundaries replaced", {
    seconds: Math.round((Date.now() - started) / 1000),
    contractorsReassigned: changes.length,
  });
  for (const change of changes) consoleLogger.info("Contractor jurisdiction changed", { ...change });
}

main()
  .catch((error) => {
    consoleLogger.error("Boundary load failed", { error: error instanceof Error ? error.message : error });
    process.exitCode = 1;
  })
  .finally(() => closePool());
