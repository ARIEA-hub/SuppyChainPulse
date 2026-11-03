/**
 * Check every loaded boundary's area against a figure that does not come from the loader.
 *
 *   npm run boundaries:verify
 *
 * Exists because a boundary can be valid and wrong. GISCO's India record polygonised into the
 * fragments that happened to close and silently dropped the mainland — 10,319 km² against 2.97
 * million — and `ST_IsValid` called the result "Valid Geometry". Nothing the loader checks could
 * have caught it; comparing the number with what the place actually is did.
 *
 * Sources of the expected figure, in order of how little they depend on this code:
 *   - US states and territories: `ALAND + AWATER` from the same TIGER archive. The Census Bureau
 *     computes those itself, on its own projection, so a polygonisation that loses a ring cannot
 *     also lose it from the attribute table.
 *   - `US-FEDERAL`: the sum of all fifty-six.
 *   - Everything else: a published figure and a tolerance, with the reason the tolerance is what it is.
 *
 * Exit code 1 when anything is outside tolerance, and — separately — when something could not be
 * checked at all. "Could not check" is not "fine": a missing archive says nothing about the area.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { closePool, getPool } from "@/lib/db/pool";
import { readZippedShapefile } from "@/lib/geo/shapefile";
import { jurisdictionCodeFor, US_STATES } from "@/lib/geo/us-states";

const CACHE = path.resolve(process.cwd(), "data", "boundaries");

interface Expectation {
  km2: number;
  /** Fractional tolerance: 0.01 is one per cent. */
  tolerance: number;
  basis: string;
}

/** Published figures for jurisdictions the US archive cannot speak about. */
const FIXED: Readonly<Record<string, Expectation>> = {
  "AU-NSW": { km2: 800_642, tolerance: 0.01, basis: "ABS: NSW land area 800,642 km²" },
  "US-OH-FRANKLIN": { km2: 1_409, tolerance: 0.03, basis: "Census: Franklin County, OH, 544 sq mi total" },
  EU: { km2: 4_233_000, tolerance: 0.02, basis: "Eurostat: EU-27 area, approx. 4.23 million km²" },
  IN: {
    // Not a precise figure on purpose. India claims 3,287,263 km²; GISCO depicts the boundaries
    // from an EU statistical standpoint and lands near 2.97 million. The check is that the mainland
    // is present — the failure it guards against was 0.3% of this — not that the depiction agrees.
    km2: 3_130_000,
    tolerance: 0.07,
    basis: "India: 2.97M (GISCO depiction) to 3.29M (claimed); a mainland-dropped result would be ~10,000",
  },
};

async function censusAreas(): Promise<Map<string, number> | null> {
  const file = path.join(CACHE, "tl_2024_us_state.zip");
  if (!existsSync(file)) return null;
  const shapefile = readZippedShapefile(await readFile(file));
  const areas = new Map<string, number>();
  for (const record of shapefile.records) {
    const land = Number(record.attributes.ALAND);
    const water = Number(record.attributes.AWATER);
    if (Number.isFinite(land) && Number.isFinite(water)) {
      areas.set(record.attributes.STATEFP, (land + water) / 1e6);
    }
  }
  return areas;
}

interface Row {
  code: string;
  loaded: number;
  expected: Expectation | null;
}

async function main(): Promise<void> {
  const pool = getPool();
  const { rows } = await pool.query<{ code: string; source: string; km2: string }>(
    `SELECT jurisdiction_code AS code, source,
            round((ST_Area(boundary_geom) / 1e6)::numeric, 1)::text AS km2
       FROM jurisdiction_boundaries ORDER BY jurisdiction_code`,
  );

  const census = await censusAreas();
  const byFips = new Map(US_STATES.map((state) => [jurisdictionCodeFor(state), state.fips]));
  const censusTotal = census === null ? null : [...census.values()].reduce((a, b) => a + b, 0);

  const results: Row[] = rows.map((row) => {
    const loaded = Number(row.km2);
    const fips = byFips.get(row.code);
    if (row.code === "US-FEDERAL") {
      return {
        code: row.code,
        loaded,
        expected: censusTotal === null ? null : { km2: censusTotal, tolerance: 0.01, basis: "sum of Census ALAND+AWATER" },
      };
    }
    if (fips !== undefined) {
      const km2 = census?.get(fips);
      return {
        code: row.code,
        loaded,
        expected: km2 === undefined ? null : { km2, tolerance: 0.01, basis: "Census ALAND+AWATER" },
      };
    }
    return { code: row.code, loaded, expected: FIXED[row.code] ?? null };
  });

  let outliers = 0;
  let unchecked = 0;
  console.log("\njurisdiction        loaded km²    expected km²   deviation  basis");
  for (const result of results) {
    if (result.expected === null) {
      unchecked += 1;
      console.log(`${result.code.padEnd(18)} ${String(result.loaded).padStart(12)}   ${"-".padStart(12)}   could not check (no independent figure)`);
      continue;
    }
    const deviation = (result.loaded - result.expected.km2) / result.expected.km2;
    const bad = Math.abs(deviation) > result.expected.tolerance;
    if (bad) outliers += 1;
    console.log(
      `${result.code.padEnd(18)} ${String(Math.round(result.loaded)).padStart(12)}   ` +
        `${String(Math.round(result.expected.km2)).padStart(12)}   ${`${(deviation * 100).toFixed(2)}%`.padStart(9)}  ` +
        `${bad ? "OUTLIER " : ""}${result.expected.basis}`,
    );
  }

  console.log(`\n${results.length} boundaries: ${outliers} outside tolerance, ${unchecked} could not be checked.`);
  if (census === null) {
    console.log("The TIGER states archive is not cached, so no US state could be checked. Run npm run boundaries:load.");
  }
  process.exitCode = outliers > 0 || unchecked > 0 ? 1 : 0;
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(closePool);
