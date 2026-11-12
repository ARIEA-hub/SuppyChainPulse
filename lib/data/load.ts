/**
 * Reading port and chokepoint series out of the tables the PortWatch ingest fills.
 * Read-only: nothing here writes, so it can run on any page view.
 */
import type { Pool } from "pg";
import { EARLY_VINTAGE_DAYS, analyse, type Analysis } from "@/lib/data/analysis";
import type { Point } from "@/lib/data/series";

export type PortMetric = "tonnes" | "portcalls";

export interface PlaceMatch {
  kind: "port" | "chokepoint";
  id: string;
  name: string;
  country: string | null;
}

/** Find places by name or UN/LOCODE. Parameters only; the text never reaches the SQL itself. */
export async function findPlaces(pool: Pool, query: string, limit = 10): Promise<PlaceMatch[]> {
  const text = query.trim();
  if (text === "") return [];
  const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const { rows } = await pool.query<{ kind: "port" | "chokepoint"; id: string; name: string; country: string | null }>(
    `SELECT * FROM (
       SELECT 'port'::text AS kind, id::text, port_name AS name, country,
              coalesce(vessel_count_total, 0) AS weight
         FROM ports WHERE port_name ILIKE $1::text OR upper(locode) = upper($2::text)
       UNION ALL
       SELECT 'chokepoint'::text, id::text, chokepoint_name, NULL::text, 0
         FROM chokepoints WHERE chokepoint_name ILIKE $1::text
     ) m ORDER BY weight DESC, name LIMIT $3::int`,
    [like, text, Math.min(Math.max(limit, 1), 50)],
  );
  return rows.map(({ kind, id, name, country }) => ({ kind, id, name, country }));
}

interface Loaded {
  points: Point[];
  earlyVintageDays: number;
}

export async function loadPortSeries(pool: Pool, portId: string, metric: PortMetric): Promise<Loaded> {
  const expression = metric === "tonnes" ? "coalesce(import_tonnes, 0) + coalesce(export_tonnes, 0)" : "portcalls";
  const nullGuard = metric === "tonnes" ? "(import_tonnes IS NULL AND export_tonnes IS NULL)" : "portcalls IS NULL";
  const { rows } = await pool.query<{ d: string; v: string | null; early: boolean }>(
    `SELECT activity_date::text AS d,
            CASE WHEN ${nullGuard} THEN NULL ELSE (${expression})::text END AS v,
            (retrieved_at::date - activity_date) <= $2::int AS early
       FROM port_daily_activity WHERE port_id = $1::uuid ORDER BY activity_date`,
    [portId, EARLY_VINTAGE_DAYS],
  );
  return { points: rows.map((row) => ({ date: row.d, value: row.v === null ? null : Number(row.v) })), earlyVintageDays: rows.filter((row) => row.early).length };
}

export async function loadChokepointSeries(pool: Pool, chokepointId: string): Promise<Loaded> {
  const { rows } = await pool.query<{ d: string; v: number | null; early: boolean }>(
    `SELECT transit_date::text AS d, transits AS v, (retrieved_at::date - transit_date) <= $2::int AS early
       FROM chokepoint_daily_transits WHERE chokepoint_id = $1::uuid ORDER BY transit_date`,
    [chokepointId, EARLY_VINTAGE_DAYS],
  );
  return { points: rows.map((row) => ({ date: row.d, value: row.v })), earlyVintageDays: rows.filter((row) => row.early).length };
}

export async function analysePlace(
  pool: Pool,
  place: PlaceMatch,
  options: { metric?: PortMetric; asOf?: string } = {},
): Promise<{ analysis: Analysis; points: Point[] }> {
  const asOf = options.asOf ?? new Date().toISOString().slice(0, 10);
  if (place.kind === "port") {
    const metric = options.metric ?? "tonnes";
    const { points, earlyVintageDays } = await loadPortSeries(pool, place.id, metric);
    return {
      points,
      analysis: analyse({
        subject: place.name,
        metric: metric === "tonnes" ? "import plus export tonnage" : "port calls",
        unit: metric === "tonnes" ? "tonnes" : "calls",
        points,
        asOf,
        earlyVintageDays,
        source: "IMF PortWatch (AIS-derived estimates)",
      }),
    };
  }
  const { points, earlyVintageDays } = await loadChokepointSeries(pool, place.id);
  return {
    points,
    analysis: analyse({ subject: place.name, metric: "vessel transits", unit: "transits", points, asOf, earlyVintageDays, source: "IMF PortWatch (AIS-derived estimates)" }),
  };
}
