/**
 * Writing PortWatch data into the database, and pointing the trade network at real places.
 *
 * Reference data (ports, chokepoints) is upserted: positions barely move, so a refresh updates in
 * place rather than creating a second Hamburg. Observations are upserted on their natural key
 * (port, date) because PortWatch revises published figures — a refresh should correct a day, not
 * duplicate it.
 *
 * The node re-pointing is the part that matters for everything built on top. Until now `trade_nodes`
 * held four invented rows with no coordinates, and the routing engine priced real arbitrage against
 * them. Matching them to real ports gives every downstream calculation a place that exists.
 */
import type { Pool, PoolClient } from "pg";
import { consoleLogger, type Logger } from "@/lib/logger";
import type {
  ChokepointRecord,
  ChokepointTransitRecord,
  PortActivityRecord,
  PortRecord,
} from "@/lib/trade/portwatch";

const BATCH_SIZE = 500;

async function inBatches<T>(rows: readonly T[], run: (batch: T[]) => Promise<void>): Promise<void> {
  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    await run(rows.slice(start, start + BATCH_SIZE));
  }
}

export async function upsertPorts(client: PoolClient, ports: readonly PortRecord[]): Promise<number> {
  let written = 0;
  await inBatches(ports, async (batch) => {
    // 19 parameters per row but 18 target columns: the geography column is one expression built
    // from two parameters (longitude, latitude). Getting that stride wrong is how the first attempt
    // produced "INSERT has more target columns than expressions".
    const PARAMS_PER_ROW = 19;
    const values = batch
      .map((_, index) => {
        const base = index * PARAMS_PER_ROW;
        const plain = (offset: number) => `$${base + offset}`;
        return (
          `(${plain(1)}, ${plain(2)}, ${plain(3)}, ${plain(4)}, ${plain(5)}, ${plain(6)}, ` +
          `ST_SetSRID(ST_MakePoint(${plain(7)}::float8, ${plain(8)}::float8), 4326)::geography, ` +
          `${plain(9)}, ${plain(10)}, ${plain(11)}, ${plain(12)}, ${plain(13)}, ${plain(14)}, ` +
          `${plain(15)}, ${plain(16)}, ${plain(17)}, ${plain(18)}::numeric, ${plain(19)}::numeric)`
        );
      })
      .join(", ");

    await client.query(
      `INSERT INTO ports
         (portwatch_id, port_name, country, country_code, continent, locode, location,
          vessel_count_total, vessel_count_container, vessel_count_dry_bulk, vessel_count_general_cargo,
          vessel_count_roro, vessel_count_tanker, industry_top1, industry_top2, industry_top3,
          share_country_maritime_import, share_country_maritime_export)
       VALUES ${values}
       ON CONFLICT (portwatch_id) DO UPDATE SET
         port_name = EXCLUDED.port_name,
         country = EXCLUDED.country,
         country_code = EXCLUDED.country_code,
         continent = EXCLUDED.continent,
         locode = EXCLUDED.locode,
         location = EXCLUDED.location,
         vessel_count_total = EXCLUDED.vessel_count_total,
         industry_top1 = EXCLUDED.industry_top1,
         share_country_maritime_import = EXCLUDED.share_country_maritime_import,
         share_country_maritime_export = EXCLUDED.share_country_maritime_export,
         retrieved_at = clock_timestamp()`,
      batch.flatMap((port) => [
        port.portwatchId,
        port.portName,
        port.country,
        port.countryCode,
        port.continent,
        port.locode,
        port.longitude,
        port.latitude,
        port.vesselCountTotal,
        port.vesselCountContainer,
        port.vesselCountDryBulk,
        port.vesselCountGeneralCargo,
        port.vesselCountRoro,
        port.vesselCountTanker,
        port.industryTop1,
        port.industryTop2,
        port.industryTop3,
        port.shareCountryMaritimeImport,
        port.shareCountryMaritimeExport,
      ]),
    );
    written += batch.length;
  });
  return written;
}

export async function upsertChokepoints(client: PoolClient, points: readonly ChokepointRecord[]): Promise<number> {
  for (const point of points) {
    await client.query(
      `INSERT INTO chokepoints (portwatch_id, chokepoint_name, location)
       VALUES ($1, $2, CASE WHEN $3::float8 IS NULL THEN NULL
                            ELSE ST_SetSRID(ST_MakePoint($3::float8, $4::float8), 4326)::geography END)
       ON CONFLICT (portwatch_id) DO UPDATE SET
         chokepoint_name = EXCLUDED.chokepoint_name,
         location = EXCLUDED.location,
         retrieved_at = clock_timestamp()`,
      [point.portwatchId, point.name, point.longitude, point.latitude],
    );
  }
  return points.length;
}

export async function upsertPortActivity(
  client: PoolClient,
  rows: readonly PortActivityRecord[],
): Promise<number> {
  let written = 0;
  await inBatches(rows, async (batch) => {
    const values = batch
      .map((_, index) => {
        const base = index * 21;
        // Every column needs an explicit cast: a VALUES list cannot infer a type for a column that
        // is NULL in every row, and the date arrives as text.
        const counts = Array.from({ length: 19 }, (_, offset) => `$${base + offset + 3}::int`).join(", ");
        return `((SELECT id FROM ports WHERE portwatch_id = $${base + 1}), $${base + 2}::date, ${counts})`;
      })
      .join(", ");

    await client.query(
      `INSERT INTO port_daily_activity
         (port_id, activity_date, portcalls, portcalls_container, portcalls_dry_bulk,
          portcalls_general_cargo, portcalls_roro, portcalls_tanker, portcalls_cargo,
          import_tonnes, import_container, import_dry_bulk, import_general_cargo, import_roro,
          import_tanker, export_tonnes, export_container, export_dry_bulk, export_general_cargo,
          export_roro, export_tanker)
       SELECT * FROM (VALUES ${values}) AS v
        WHERE v.column1 IS NOT NULL
       -- Revised figures replace every count, not just the headline three; a revised breakdown that
       -- is not stored leaves the totals and the parts disagreeing.
       ON CONFLICT (port_id, activity_date) DO UPDATE SET
         portcalls = EXCLUDED.portcalls,
         portcalls_container = EXCLUDED.portcalls_container,
         portcalls_dry_bulk = EXCLUDED.portcalls_dry_bulk,
         portcalls_general_cargo = EXCLUDED.portcalls_general_cargo,
         portcalls_roro = EXCLUDED.portcalls_roro,
         portcalls_tanker = EXCLUDED.portcalls_tanker,
         portcalls_cargo = EXCLUDED.portcalls_cargo,
         import_tonnes = EXCLUDED.import_tonnes,
         import_container = EXCLUDED.import_container,
         import_dry_bulk = EXCLUDED.import_dry_bulk,
         import_general_cargo = EXCLUDED.import_general_cargo,
         import_roro = EXCLUDED.import_roro,
         import_tanker = EXCLUDED.import_tanker,
         export_tonnes = EXCLUDED.export_tonnes,
         export_container = EXCLUDED.export_container,
         export_dry_bulk = EXCLUDED.export_dry_bulk,
         export_general_cargo = EXCLUDED.export_general_cargo,
         export_roro = EXCLUDED.export_roro,
         export_tanker = EXCLUDED.export_tanker,
         retrieved_at = clock_timestamp()`,
      batch.flatMap((row) => [
        row.portwatchId,
        row.activityDate,
        row.portcalls,
        row.portcallsContainer,
        row.portcallsDryBulk,
        row.portcallsGeneralCargo,
        row.portcallsRoro,
        row.portcallsTanker,
        row.portcallsCargo,
        row.importTonnes,
        row.importContainer,
        row.importDryBulk,
        row.importGeneralCargo,
        row.importRoro,
        row.importTanker,
        row.exportTonnes,
        row.exportContainer,
        row.exportDryBulk,
        row.exportGeneralCargo,
        row.exportRoro,
        row.exportTanker,
      ]),
    );
    written += batch.length;
  });
  return written;
}

export async function upsertChokepointTransits(
  client: PoolClient,
  rows: readonly ChokepointTransitRecord[],
): Promise<number> {
  let written = 0;
  await inBatches(rows, async (batch) => {
    for (const row of batch) {
      await client.query(
        `INSERT INTO chokepoint_daily_transits
           (chokepoint_id, transit_date, transits, transits_container, transits_dry_bulk,
            transits_general_cargo, transits_roro, transits_tanker, capacity, capacity_container,
            capacity_dry_bulk, capacity_general_cargo, capacity_roro, capacity_tanker)
         SELECT c.id, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
           FROM chokepoints c WHERE c.portwatch_id = $1
         ON CONFLICT (chokepoint_id, transit_date) DO UPDATE SET
           transits = EXCLUDED.transits,
           transits_container = EXCLUDED.transits_container,
           transits_dry_bulk = EXCLUDED.transits_dry_bulk,
           transits_general_cargo = EXCLUDED.transits_general_cargo,
           transits_roro = EXCLUDED.transits_roro,
           transits_tanker = EXCLUDED.transits_tanker,
           capacity = EXCLUDED.capacity,
           capacity_container = EXCLUDED.capacity_container,
           capacity_dry_bulk = EXCLUDED.capacity_dry_bulk,
           capacity_general_cargo = EXCLUDED.capacity_general_cargo,
           capacity_roro = EXCLUDED.capacity_roro,
           capacity_tanker = EXCLUDED.capacity_tanker,
           retrieved_at = clock_timestamp()`,
        [
          row.portwatchId,
          row.transitDate,
          row.transits,
          row.transitsContainer,
          row.transitsDryBulk,
          row.transitsGeneralCargo,
          row.transitsRoro,
          row.transitsTanker,
          row.capacity,
          row.capacityContainer,
          row.capacityDryBulk,
          row.capacityGeneralCargo,
          row.capacityRoro,
          row.capacityTanker,
        ],
      );
      written += 1;
    }
  });
  return written;
}

export interface NodeMapping {
  /** The node to re-point, matched on its current name. */
  nodeName: string;
  /** A real port to point it at, matched on LOCODE first, then name and country. */
  locode?: string;
  portNameLike?: string;
  countryCode?: string;
  /** What to rename the node to, now that it stands for a real place. */
  newName?: string;
}

export interface RepointResult {
  nodeName: string;
  matchedPort: string | null;
  locode: string | null;
  latitude: number | null;
  longitude: number | null;
}

/**
 * Point invented trade nodes at real ports, giving them coordinates for the first time.
 *
 * Matching prefers LOCODE, which is unambiguous, and falls back to name and country. A node that
 * matches nothing is left exactly as it was and reported — silently inventing a position would be
 * the same mistake the demo data made in the first place.
 */
export async function repointTradeNodes(
  client: PoolClient,
  mappings: readonly NodeMapping[],
  logger: Logger = consoleLogger,
): Promise<RepointResult[]> {
  const results: RepointResult[] = [];

  for (const mapping of mappings) {
    const { rows } = await client.query<{
      id: string;
      port_name: string;
      locode: string | null;
      latitude: number;
      longitude: number;
    }>(
      `SELECT id, port_name, locode,
              ST_Y(location::geometry) AS latitude, ST_X(location::geometry) AS longitude
         FROM ports
        WHERE ($1::text IS NOT NULL AND locode = $1)
           OR ($1::text IS NULL AND port_name ILIKE $2 AND ($3::text IS NULL OR country_code = $3))
        ORDER BY vessel_count_total DESC NULLS LAST
        LIMIT 1`,
      [mapping.locode ?? null, `%${mapping.portNameLike ?? mapping.nodeName}%`, mapping.countryCode ?? null],
    );

    if (rows.length === 0) {
      logger.warn("No real port matched this trade node; leaving it untouched", { node: mapping.nodeName });
      results.push({ nodeName: mapping.nodeName, matchedPort: null, locode: null, latitude: null, longitude: null });
      continue;
    }

    const port = rows[0];
    await client.query(
      `UPDATE trade_nodes
          SET port_id = $2::uuid,
              node_name = COALESCE($3, node_name),
              location_point = (SELECT location FROM ports WHERE id = $2::uuid)
        WHERE node_name = $1`,
      [mapping.nodeName, port.id, mapping.newName ?? null],
    );

    results.push({
      nodeName: mapping.nodeName,
      matchedPort: port.port_name,
      locode: port.locode,
      latitude: Number(port.latitude),
      longitude: Number(port.longitude),
    });
  }

  return results;
}

export async function withTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
