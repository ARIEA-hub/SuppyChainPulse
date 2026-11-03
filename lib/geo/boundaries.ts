/**
 * Loads official administrative boundaries into `jurisdiction_boundaries`, replacing the coarse
 * `reference_fixture` outlines seeded by migration 0003.
 *
 * Sources are official and versioned:
 *   - US: Census Bureau TIGER/Line 2024 (legal boundaries, including water areas: Great Lakes and
 *     coastal waters to the state line). NAD83, EPSG:4269.
 *   - Australia: ABS ASGS Edition 3 (2021) State and Territory boundaries. GDA2020, EPSG:7844.
 *   - India and the EU: Eurostat GISCO reference countries 2024 (1:1M), already WGS84.
 * TIGER/Line rather than the generalised cartographic-boundary files, because those are clipped to
 * the shoreline and generalised by hundreds of metres, enough to move a contractor across a county line.
 *
 * Pipeline per target (all in one transaction, so a failure changes nothing):
 *   rings -> ST_Node + ST_UnaryUnion -> ST_BuildArea (holes by nesting) -> ST_MakeValid if needed
 *   -> ST_Transform to 4326
 *   -> ST_Union of the selected records -> ST_Segmentize(0.1 deg) -> geography.
 * NAD83 / GDA2020 -> WGS84 has no grid shift available here (PROJ network off), so PostGIS applies a
 * ballpark transform: ~1-2 m, far below the matching radius and the source data's own accuracy.
 *
 * No simplification by default. Simplifying a state and its counties independently opens slivers
 * between them where a contractor is "in the county but not the state", and a state policy would miss it.
 *
 * Replacing a boundary re-derives every contractor's jurisdiction (trigger from 0003). If a contractor
 * falls outside every boundary, the load fails and names it, rather than leaving it unresolved.
 */
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { readZippedShapefile, ringsToWkt, type Shapefile } from "@/lib/geo/shapefile";
import { jurisdictionCodeFor, US_STATES } from "@/lib/geo/us-states";

export interface BoundarySource {
  /** Stable key, also the cached file name. */
  key: string;
  url: string;
  /** Human description recorded in `source_detail`. */
  description: string;
  srid: number;
  /** Must match the archive's .prj, so a changed or mislabelled file cannot be loaded with the wrong datum. */
  datumPattern: RegExp;
}

export interface BoundaryTarget {
  jurisdictionCode: string;
  name: string;
  adminLevel: number;
  countryCode: string;
  source: BoundarySource;
  /** Which records of the source make up this jurisdiction (unioned). */
  select: (attributes: Record<string, string>) => boolean;
  /** Records the selection must match; guards against a source whose codes changed. */
  expectedRecords: number;
}

const TIGER_STATES: BoundarySource = {
  key: "tl_2024_us_state",
  url: "https://www2.census.gov/geo/tiger/TIGER2024/STATE/tl_2024_us_state.zip",
  description: "US Census Bureau TIGER/Line 2024, States and Equivalent Entities (tl_2024_us_state)",
  srid: 4269,
  datumPattern: /North_American_1983/,
};

const TIGER_COUNTIES: BoundarySource = {
  key: "tl_2024_us_county",
  url: "https://www2.census.gov/geo/tiger/TIGER2024/COUNTY/tl_2024_us_county.zip",
  description: "US Census Bureau TIGER/Line 2024, Counties and Equivalent Entities (tl_2024_us_county)",
  srid: 4269,
  datumPattern: /North_American_1983/,
};

const ABS_STATES: BoundarySource = {
  key: "STE_2021_AUST_SHP_GDA2020",
  url:
    "https://www.abs.gov.au/statistics/standards/australian-statistical-geography-standard-asgs-edition-3/" +
    "jul2021-jun2026/access-and-downloads/digital-boundary-files/STE_2021_AUST_SHP_GDA2020.zip",
  description: "Australian Bureau of Statistics ASGS Edition 3, State and Territory 2021 (STE_2021_AUST_GDA2020)",
  srid: 7844,
  datumPattern: /GDA2020|Geocentric_Datum_of_Australia_2020/,
};

/**
 * Eurostat GISCO reference countries. Official EU statistical geodata, openly licensed, and the
 * only one of these archives that is already WGS84 so no datum shift applies at all.
 *
 * It carries every country, not only European ones, which is what makes an Indian boundary
 * available without a second source. That convenience comes with a caveat worth stating: GISCO
 * depicts disputed boundaries from an EU statistical standpoint, which is not necessarily the
 * depiction the Indian government requires of maps published in India. It is used here to decide
 * which jurisdiction a contractor's point falls in, not to draw a map for anyone — but if this
 * system ever displays an Indian map, Survey of India data should replace this for IND.
 */
const GISCO_COUNTRIES: BoundarySource = {
  key: "CNTR_RG_01M_2024_4326",
  url: "https://gisco-services.ec.europa.eu/distribution/v2/countries/shp/CNTR_RG_01M_2024_4326.shp.zip",
  description:
    "Eurostat GISCO reference countries 2024, 1:1 million, EPSG:4326 (CNTR_RG_01M_2024_4326). " +
    "(C) EuroGeographics for the administrative boundaries.",
  srid: 4326,
  datumPattern: /WGS_1984|WGS 84/,
};

/**
 * Codes that already have a hand-written entry in `BOUNDARY_TARGETS`. The generator skips them so
 * the table holds each jurisdiction once; a test asserts the codes are unique.
 */
const HAND_WRITTEN_US_CODES: ReadonlySet<string> = new Set(["US-OH", "US-NV", "US-VA", "US-WY"]);

/**
 * One state-level target per row of the US state table that does not already have one, selected from
 * the cached TIGER states archive by FIPS code.
 *
 * Generated rather than written out because the list is a fact about the country, not a decision:
 * every state the system can *name* (`findNamedStates`) is one it must also be able to *scope*, and
 * a hand-kept subset is exactly how a rule naming Montana once slipped past a guard that knew only
 * four states. Same archive, same `select` shape and same `expectedRecords` check as the entries
 * written by hand, so a changed FIPS code fails the load instead of loading the wrong place.
 */
function generatedUsStateTargets(): BoundaryTarget[] {
  return US_STATES.filter((state) => !HAND_WRITTEN_US_CODES.has(jurisdictionCodeFor(state))).map((state) => ({
    jurisdictionCode: jurisdictionCodeFor(state),
    name: state.name,
    adminLevel: 1,
    countryCode: "USA",
    source: TIGER_STATES,
    select: (row) => row.STATEFP === state.fips,
    expectedRecords: 1,
  }));
}

/**
 * The jurisdictions this deployment operates in. Add a row per corridor; the source files are
 * national, so a new US state or county is one more entry with its FIPS code.
 */
export const BOUNDARY_TARGETS: readonly BoundaryTarget[] = [
  {
    jurisdictionCode: "US-FEDERAL",
    name: "United States (50 states, DC, Puerto Rico and island areas)",
    adminLevel: 0,
    countryCode: "USA",
    source: TIGER_STATES,
    // Federal programmes (e.g. Build America, Buy America) reach territories as well as states.
    select: () => true,
    expectedRecords: 56,
  },
  {
    jurisdictionCode: "US-OH",
    name: "Ohio",
    adminLevel: 1,
    countryCode: "USA",
    source: TIGER_STATES,
    select: (row) => row.STATEFP === "39",
    expectedRecords: 1,
  },
  {
    jurisdictionCode: "US-OH-FRANKLIN",
    name: "Franklin County, Ohio",
    adminLevel: 2,
    countryCode: "USA",
    source: TIGER_COUNTIES,
    select: (row) => row.GEOID === "39049",
    expectedRecords: 1,
  },
  {
    jurisdictionCode: "AU-NSW",
    name: "New South Wales",
    adminLevel: 1,
    countryCode: "AUS",
    source: ABS_STATES,
    select: (row) => row.STE_CODE21 === "1",
    expectedRecords: 1,
  },
  // States that have appeared in real polled rules as programme approvals. Each one is a rule the
  // Federal Register carries as a federal instrument but which binds one state, so without its
  // boundary the policy is stored against US-FEDERAL and reaches contractors it does not touch.
  {
    jurisdictionCode: "US-NV",
    name: "Nevada",
    adminLevel: 1,
    countryCode: "USA",
    source: TIGER_STATES,
    select: (row) => row.STATEFP === "32",
    expectedRecords: 1,
  },
  {
    jurisdictionCode: "US-VA",
    name: "Virginia",
    adminLevel: 1,
    countryCode: "USA",
    source: TIGER_STATES,
    select: (row) => row.STATEFP === "51",
    expectedRecords: 1,
  },
  {
    jurisdictionCode: "US-WY",
    name: "Wyoming",
    adminLevel: 1,
    countryCode: "USA",
    source: TIGER_STATES,
    select: (row) => row.STATEFP === "56",
    expectedRecords: 1,
  },
  {
    // Without this every counterparty in the register sits outside every boundary, so no Indian
    // rule can be scoped to them and the regulatory path cannot reach the supplier base at all.
    jurisdictionCode: "IN",
    name: "India",
    adminLevel: 0,
    countryCode: "IND",
    source: GISCO_COUNTRIES,
    select: (row) => row.ISO3_CODE === "IND",
    expectedRecords: 1,
  },
  {
    // The EU as one jurisdiction, because a regulation binds the union rather than a member state.
    // `EU_STAT` is GISCO's own membership flag, so this follows accessions without a code list
    // here going stale. 'EUU' is the World Bank's alpha-3 for the union; ISO assigns none.
    jurisdictionCode: "EU",
    name: "European Union",
    adminLevel: 0,
    countryCode: "EUU",
    source: GISCO_COUNTRIES,
    select: (row) => row.EU_STAT === "T",
    expectedRecords: 27,
  },
  // Every remaining US state, district and territory, generated from the FIPS table.
  ...generatedUsStateTargets(),
];

export interface LoadedArchive {
  source: BoundarySource;
  shapefile: Shapefile;
  sha256: string;
}

export function openArchive(source: BoundarySource, archive: Buffer): LoadedArchive {
  const shapefile = readZippedShapefile(archive);
  if (!source.datumPattern.test(shapefile.projection)) {
    throw new Error(`${source.key}: .prj does not declare the expected datum (${source.datumPattern}); refusing to load`);
  }
  return { source, shapefile, sha256: createHash("sha256").update(archive).digest("hex") };
}

export interface BoundaryLoadReport {
  jurisdictionCode: string;
  records: number;
  repairedRecords: number;
  vertices: number;
  areaKm2: number;
}

export interface JurisdictionChange {
  company: string;
  before: string;
  after: string;
}

/**
 * Replace each target's geometry inside `client`'s open transaction. The caller commits or rolls back.
 */
export async function replaceBoundaries(
  client: PoolClient,
  targets: readonly BoundaryTarget[],
  archives: ReadonlyMap<string, LoadedArchive>,
): Promise<{ reports: BoundaryLoadReport[]; changes: JurisdictionChange[] }> {
  const before = await client.query<{ id: string; company_name: string; jurisdiction: string }>(
    "SELECT id, company_name, jurisdiction FROM contractors",
  );

  await client.query("CREATE TEMP TABLE boundary_parts (code TEXT, geom geometry, repaired BOOLEAN) ON COMMIT DROP");
  const reports: BoundaryLoadReport[] = [];

  for (const target of targets) {
    const archive = archives.get(target.source.key);
    if (!archive) throw new Error(`no archive loaded for ${target.source.key}`);
    const selected = archive.shapefile.records.filter((record) => target.select(record.attributes));
    if (selected.length !== target.expectedRecords) {
      throw new Error(
        `${target.jurisdictionCode}: expected ${target.expectedRecords} record(s) in ${target.source.key}, found ${selected.length}`,
      );
    }

    for (const record of selected) {
      await client.query(
        // ST_Node + ST_UnaryUnion before building. ST_BuildArea does not node its input, so a
        // record whose rings cross — GISCO's India does, at the disputed boundaries — polygonises
        // into the fragments that happen to close and silently discards the mainland. India came
        // out as 10,319 km² against an expected 2.97 million, and ST_IsValid called the result
        // **valid**: the geometry was well formed and simply wrong, which is why the repair check
        // below could never have caught it. Noding is a no-op for well-formed records (France and
        // every US and AU boundary here are unchanged to the square kilometre).
        `WITH built AS (SELECT ST_BuildArea(ST_UnaryUnion(ST_Node(ST_GeomFromText($2, $3::int)))) AS g)
         INSERT INTO boundary_parts (code, geom, repaired)
         SELECT $1, ST_Transform(CASE WHEN ST_IsValid(g) THEN g ELSE ST_CollectionExtract(ST_MakeValid(g), 3) END, 4326),
                NOT ST_IsValid(g)
           FROM built`,
        [target.jurisdictionCode, ringsToWkt(record.rings), target.source.srid],
      );
    }

    const detail = `${target.source.description}; ${selected.length} record(s); sha256 ${archive.sha256}; ${target.source.url}`;
    const { rows } = await client.query<{ repaired: number; vertices: number; area_km2: number }>(
      `WITH merged AS (
         SELECT ST_Multi(ST_Segmentize(ST_Union(geom), 0.1))::geography AS g,
                count(*) FILTER (WHERE repaired)::int AS repaired
           FROM boundary_parts WHERE code = $1
       )
       INSERT INTO jurisdiction_boundaries
         (jurisdiction_code, name, admin_level, country_code, source, source_detail, boundary_geom)
       SELECT $1, $2, $3, $4, 'authoritative', $5, g FROM merged
       ON CONFLICT (jurisdiction_code) DO UPDATE SET
         name = EXCLUDED.name, admin_level = EXCLUDED.admin_level, country_code = EXCLUDED.country_code,
         source = EXCLUDED.source, source_detail = EXCLUDED.source_detail, boundary_geom = EXCLUDED.boundary_geom
       RETURNING (SELECT repaired FROM merged) AS repaired,
                 ST_NPoints(boundary_geom::geometry) AS vertices,
                 (ST_Area(boundary_geom) / 1e6)::float8 AS area_km2`,
      [target.jurisdictionCode, target.name, target.adminLevel, target.countryCode, detail],
    );
    reports.push({
      jurisdictionCode: target.jurisdictionCode,
      records: selected.length,
      repairedRecords: rows[0].repaired,
      vertices: rows[0].vertices,
      areaKm2: rows[0].area_km2,
    });
  }

  const after = new Map(
    (await client.query<{ id: string; jurisdiction: string }>("SELECT id, jurisdiction FROM contractors")).rows.map(
      (row) => [row.id, row.jurisdiction],
    ),
  );
  const changes = before.rows
    .filter((row) => after.get(row.id) !== row.jurisdiction)
    .map((row) => ({ company: row.company_name, before: row.jurisdiction, after: after.get(row.id) ?? "(none)" }));
  return { reports, changes };
}

/** Convenience wrapper: one transaction, rolled back when `dryRun`. */
export async function loadBoundaries(
  pool: Pool,
  targets: readonly BoundaryTarget[],
  archives: ReadonlyMap<string, LoadedArchive>,
  options: { dryRun: boolean },
): Promise<{ reports: BoundaryLoadReport[]; changes: JurisdictionChange[] }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await replaceBoundaries(client, targets, archives);
    await client.query(options.dryRun ? "ROLLBACK" : "COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
