/**
 * Loading the OFAC files into the local denied-party cache.
 *
 * The screening gate (0008) is fail-closed and clears nobody until this has run, which is the
 * correct default and also means this is the single most consequential job in the system: a load
 * that silently drops designations would clear people it should block.
 *
 * So the whole load is one transaction. Either a complete snapshot exists or the previous one stays
 * current — there is never a window in which the cache is half a list, and a failure leaves
 * yesterday's list in force rather than nothing.
 *
 * Recording a new snapshot has a deliberate side effect: `contractor_screening_ok` compares each
 * clear result against the current snapshots' `retrieved_at`, so loading a list invalidates every
 * earlier clearance and everyone must be re-screened before the next send. That is the point. A
 * clearance taken against last week's list says nothing about this week's designations.
 */
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { buildOfacParties, type OfacParty } from "@/lib/compliance/ofac";
import { consoleLogger, type Logger } from "@/lib/logger";

export const OFAC_SDN_URL = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV";
export const OFAC_ALT_URL = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ALT.CSV";

/** Rows per multi-row INSERT. Large enough to be fast, small enough to stay under parameter limits. */
const BATCH_SIZE = 500;

export interface FetchedFile {
  text: string;
  sha256: string;
  /** The publication date OFAC served it under, when it can be established. */
  publishedAt: Date | null;
  url: string;
}

export type FileFetcher = (url: string) => Promise<FetchedFile>;

function sha256Of(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * The published URL redirects to a signed storage URL whose path carries the publication date
 * (`/Published/<id>/2026-10-09/...`). That is a better `source_published_at` than the time we
 * happened to download it; `Last-Modified` is the fallback.
 */
export function publicationDateFrom(finalUrl: string, lastModified: string | null): Date | null {
  const fromPath = /\/(\d{4}-\d{2}-\d{2})\//.exec(finalUrl);
  if (fromPath !== null) {
    const parsed = new Date(`${fromPath[1]}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  if (lastModified !== null) {
    const parsed = new Date(lastModified);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

export const fetchPublishedFile: FileFetcher = async (url) => {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  const text = await response.text();
  return {
    text,
    sha256: sha256Of(text),
    publishedAt: publicationDateFrom(response.url, response.headers.get("last-modified")),
    url,
  };
};

export interface IngestResult {
  snapshotId: string;
  listSource: "OFAC_SDN";
  parties: number;
  names: number;
  identifiers: number;
  publishedAt: Date;
  sha256: string;
  supersededSnapshotId: string | null;
}

async function insertBatched<T>(
  client: PoolClient,
  rows: T[],
  columnsPerRow: number,
  statement: (placeholders: string) => string,
  toValues: (row: T) => unknown[],
): Promise<void> {
  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    const slice = rows.slice(start, start + BATCH_SIZE);
    const placeholders = slice
      .map((_, rowIndex) => {
        const base = rowIndex * columnsPerRow;
        return `(${Array.from({ length: columnsPerRow }, (_, column) => `$${base + column + 1}`).join(", ")})`;
      })
      .join(", ");
    await client.query(statement(placeholders), slice.flatMap(toValues));
  }
}

export interface IngestOptions {
  sdn: FetchedFile;
  alt: FetchedFile;
  logger?: Logger;
  note?: string;
}

/**
 * Replace the current OFAC SDN snapshot with a freshly parsed one, atomically.
 *
 * The parties are inserted first so their generated ids can carry the names and identifiers; all of
 * it happens inside the transaction, so a parse or constraint failure anywhere leaves the previous
 * snapshot untouched and still current.
 */
export async function ingestOfacSdn(pool: Pool, options: IngestOptions): Promise<IngestResult> {
  const logger = options.logger ?? consoleLogger;
  const parties: OfacParty[] = buildOfacParties(options.sdn.text, options.alt.text);
  if (parties.length === 0) {
    // An empty parse against a multi-megabyte download means the format changed, not that OFAC
    // designated nobody. Refuse rather than install an empty list that clears everyone.
    throw new Error("OFAC parse produced no parties; refusing to install an empty snapshot");
  }

  // One sha over both files: the pair is what was screened against.
  const sha256 = createHash("sha256").update(options.sdn.sha256).update(options.alt.sha256).digest("hex");
  const publishedAt = options.sdn.publishedAt ?? options.alt.publishedAt ?? new Date();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const superseded = await client.query<{ id: string }>(
      `UPDATE sanctions_list_snapshots
          SET superseded_at = clock_timestamp()
        WHERE list_source = 'OFAC_SDN' AND superseded_at IS NULL
      RETURNING id`,
    );

    const snapshot = await client.query<{ id: string }>(
      `INSERT INTO sanctions_list_snapshots
         (list_source, source_published_at, record_count, sha256, source_url, note)
       VALUES ('OFAC_SDN', $1, $2, $3, $4, $5)
       RETURNING id`,
      [publishedAt, parties.length, sha256, options.sdn.url, options.note ?? null],
    );
    const snapshotId = snapshot.rows[0].id;

    const partyIds = new Map<string, string>();
    for (let start = 0; start < parties.length; start += BATCH_SIZE) {
      const slice = parties.slice(start, start + BATCH_SIZE);
      const placeholders = slice
        .map((_, index) => {
          const base = index * 6;
          return `($${base + 1}::uuid, 'OFAC_SDN', $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::text[], $${base + 6}::jsonb)`;
        })
        .join(", ");
      const { rows } = await client.query<{ id: string; source_uid: string }>(
        `INSERT INTO cached_denied_parties
           (snapshot_id, list_source, source_uid, party_type, primary_name, programs, raw)
         VALUES ${placeholders}
         RETURNING id, source_uid`,
        slice.flatMap((party) => [
          snapshotId,
          party.sourceUid,
          party.partyType,
          party.primaryName,
          party.programs,
          JSON.stringify({ remarks: party.remarks }),
        ]),
      );
      for (const row of rows) partyIds.set(row.source_uid, row.id);
    }

    const nameRows = parties.flatMap((party) =>
      party.names.map((entry) => ({ partyId: partyIds.get(party.sourceUid) as string, ...entry })),
    );
    await insertBatched(
      client,
      nameRows,
      3,
      (placeholders) =>
        `INSERT INTO cached_denied_party_names (denied_party_id, name, name_type) VALUES ${placeholders}`,
      (row) => [row.partyId, row.name, row.nameType],
    );

    const identifierRows = parties.flatMap((party) =>
      party.identifiers.map((identifier) => ({
        partyId: partyIds.get(party.sourceUid) as string,
        ...identifier,
      })),
    );
    await insertBatched(
      client,
      identifierRows,
      3,
      (placeholders) =>
        `INSERT INTO cached_denied_party_identifiers (denied_party_id, id_type, id_value) VALUES ${placeholders}`,
      (row) => [row.partyId, row.idType, row.value],
    );

    await client.query("COMMIT");

    logger.info("OFAC SDN snapshot installed", {
      snapshotId,
      parties: parties.length,
      names: nameRows.length,
      identifiers: identifierRows.length,
      publishedAt: publishedAt.toISOString().slice(0, 10),
    });

    return {
      snapshotId,
      listSource: "OFAC_SDN",
      parties: parties.length,
      names: nameRows.length,
      identifiers: identifierRows.length,
      publishedAt,
      sha256,
      supersededSnapshotId: superseded.rows[0]?.id ?? null,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Fetch both files and install them. The fetcher is injectable so tests never hit the network. */
export async function loadOfacFromSource(
  pool: Pool,
  options: { fetcher?: FileFetcher; logger?: Logger; note?: string } = {},
): Promise<IngestResult> {
  const fetcher = options.fetcher ?? fetchPublishedFile;
  const [sdn, alt] = await Promise.all([fetcher(OFAC_SDN_URL), fetcher(OFAC_ALT_URL)]);
  return ingestOfacSdn(pool, { sdn, alt, logger: options.logger, note: options.note });
}
