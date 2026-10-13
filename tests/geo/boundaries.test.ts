/**
 * Shapefile reader and boundary loader, against a synthetic archive built here byte by byte, so the
 * suite needs no network and no downloaded Census file.
 */
import { deflateRawSync } from "node:zlib";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadBoundaries, openArchive, type BoundarySource, type BoundaryTarget } from "@/lib/geo/boundaries";
import { readZippedShapefile, ringsToWkt, type Ring } from "@/lib/geo/shapefile";
import { createTestPool, hasTestDb, resetSchema, truncateAll } from "../helpers/db";

// --- tiny shapefile + zip writers ---------------------------------------------------------------

function shp(shapes: Ring[][]): Buffer {
  const records = shapes.map((rings, index) => {
    const points = rings.flat();
    const content = Buffer.alloc(44 + rings.length * 4 + points.length * 16);
    content.writeInt32LE(5, 0);
    content.writeInt32LE(rings.length, 36);
    content.writeInt32LE(points.length, 40);
    let start = 0;
    rings.forEach((ring, part) => {
      content.writeInt32LE(start, 44 + part * 4);
      start += ring.length;
    });
    points.forEach(([x, y], point) => {
      content.writeDoubleLE(x, 44 + rings.length * 4 + point * 16);
      content.writeDoubleLE(y, 44 + rings.length * 4 + point * 16 + 8);
    });
    const header = Buffer.alloc(8);
    header.writeInt32BE(index + 1, 0);
    header.writeInt32BE(content.length / 2, 4);
    return Buffer.concat([header, content]);
  });
  const body = Buffer.concat(records);
  const header = Buffer.alloc(100);
  header.writeInt32BE(9994, 0);
  header.writeInt32BE((100 + body.length) / 2, 24);
  header.writeInt32LE(1000, 28);
  header.writeInt32LE(5, 32);
  return Buffer.concat([header, body]);
}

function dbf(field: string, values: string[]): Buffer {
  const width = 10;
  const header = Buffer.alloc(32 + 32 + 1);
  header[0] = 3;
  header.writeUInt32LE(values.length, 4);
  header.writeUInt16LE(header.length, 8);
  header.writeUInt16LE(1 + width, 10);
  header.write(field, 32, "latin1");
  header[32 + 11] = "C".charCodeAt(0);
  header[32 + 16] = width;
  header[64] = 0x0d;
  const rows = values.map((value) => Buffer.from(` ${value.padEnd(width)}`, "utf8"));
  return Buffer.concat([header, ...rows, Buffer.from([0x1a])]);
}

function zip(files: Record<string, Buffer>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const compressed = deflateRawSync(data);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, compressed);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// Franklin County, as a fake: a square around Columbus with a hole cut out of it, plus a detached
// island far to the east that must still belong to the same jurisdiction.
const square: Ring = [[-83.3, 39.8], [-83.3, 40.2], [-82.7, 40.2], [-82.7, 39.8], [-83.3, 39.8]];
const hole: Ring = [[-83.1, 39.9], [-82.9, 39.9], [-82.9, 40.0], [-83.1, 40.0], [-83.1, 39.9]];
const island: Ring = [[-82.5, 39.8], [-82.5, 39.9], [-82.4, 39.9], [-82.4, 39.8], [-82.5, 39.8]];
const elsewhere: Ring = [[-90, 30], [-90, 31], [-89, 31], [-89, 30], [-90, 30]];

const PRJ = 'GEOGCS["GCS_North_American_1983",DATUM["D_North_American_1983",SPHEROID["GRS_1980",6378137,298.257222101]]]';
const archive = () =>
  zip({
    "fake_county.shp": shp([[square, hole, island], [elsewhere]]),
    "fake_county.dbf": dbf("GEOID", ["39049", "22001"]),
    "fake_county.prj": Buffer.from(PRJ),
  });

const SOURCE: BoundarySource = {
  key: "fake_county",
  url: "https://example.invalid/fake_county.zip",
  description: "Synthetic test archive",
  srid: 4269,
  datumPattern: /North_American_1983/,
};

const FRANKLIN: BoundaryTarget = {
  jurisdictionCode: "US-OH-FRANKLIN",
  name: "Franklin County, Ohio",
  adminLevel: 2,
  countryCode: "USA",
  source: SOURCE,
  select: (row) => row.GEOID === "39049",
  expectedRecords: 1,
};

describe("readZippedShapefile", () => {
  it("reads rings, attributes and projection, aligned record by record", () => {
    const file = readZippedShapefile(archive());

    expect(file.records.map((r) => r.attributes)).toEqual([{ GEOID: "39049" }, { GEOID: "22001" }]);
    expect(file.records[0].rings).toEqual([square, hole, island]);
    expect(file.projection).toContain("North_American_1983");
    expect(ringsToWkt([island])).toBe("MULTILINESTRING((-82.5 39.8,-82.5 39.9,-82.4 39.9,-82.4 39.8,-82.5 39.8))");
  });

  it("refuses an archive whose datum is not the one the source declares", () => {
    expect(() => openArchive({ ...SOURCE, datumPattern: /GDA2020/ }, archive())).toThrow(/expected datum/);
  });
});

describe.skipIf(!hasTestDb)("loadBoundaries", () => {
  let pool: Pool;
  const archives = () => new Map([[SOURCE.key, openArchive(SOURCE, archive())]]);

  // Loading commits, so each test starts from the fixture boundaries migration 0003 seeds.
  let fixtures: Array<{ jurisdiction_code: string; source: string; source_detail: string; geom: string }>;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
    fixtures = (
      await pool.query(
        "SELECT jurisdiction_code, source, source_detail, boundary_geom::text AS geom FROM jurisdiction_boundaries",
      )
    ).rows;
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await truncateAll(pool);
    for (const row of fixtures) {
      await pool.query(
        `UPDATE jurisdiction_boundaries
            SET boundary_geom = $2::geography, source = $3, source_detail = $4
          WHERE jurisdiction_code = $1`,
        [row.jurisdiction_code, row.geom, row.source, row.source_detail],
      );
    }
  });

  const contains = async (lon: number, lat: number) =>
    (
      await pool.query(
        `SELECT ST_Intersects(boundary_geom, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) AS inside
           FROM jurisdiction_boundaries WHERE jurisdiction_code = 'US-OH-FRANKLIN'`,
        [lon, lat],
      )
    ).rows[0].inside;

  const addContractor = (name: string, lon: number, lat: number) =>
    pool.query(
      `INSERT INTO contractors (company_name, primary_trade, location_point, contact_email)
       VALUES ($1, 'electrical', ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, 'x@demo.example')`,
      [name, lon, lat],
    );

  it("replaces the fixture with provenance, keeps holes as holes and islands in the jurisdiction", async () => {
    await addContractor("In the hole", -83.0, 39.95); // inside the fixture county; in the hole of the new one

    const { reports, changes } = await loadBoundaries(pool, [FRANKLIN], archives(), { dryRun: false });

    const { rows } = await pool.query(
      "SELECT source, source_detail FROM jurisdiction_boundaries WHERE jurisdiction_code = 'US-OH-FRANKLIN'",
    );
    expect(rows[0].source).toBe("authoritative");
    expect(rows[0].source_detail).toMatch(/Synthetic test archive; 1 record\(s\); sha256 [0-9a-f]{64}/);
    expect(reports).toMatchObject([{ jurisdictionCode: "US-OH-FRANKLIN", records: 1, repairedRecords: 0 }]);
    expect(await contains(-83.2, 40.1)).toBe(true);
    expect(await contains(-83.0, 39.95)).toBe(false); // the hole
    expect(await contains(-82.45, 39.85)).toBe(true); // the island
    expect(changes).toEqual([{ company: "In the hole", before: "US-OH-FRANKLIN", after: "US-OH" }]);
  });

  it("changes nothing on a dry run", async () => {
    await loadBoundaries(pool, [FRANKLIN], archives(), { dryRun: true });

    const { rows } = await pool.query("SELECT source FROM jurisdiction_boundaries WHERE jurisdiction_code = 'US-OH-FRANKLIN'");
    expect(rows[0].source).toBe("reference_fixture");
  });

  it("refuses a selection that matches an unexpected number of records", async () => {
    await expect(
      loadBoundaries(pool, [{ ...FRANKLIN, select: () => true }], archives(), { dryRun: false }),
    ).rejects.toThrow(/expected 1 record\(s\) in fake_county, found 2/);
  });

  it("rolls everything back when a contractor would fall outside every boundary", async () => {
    // Inside the fixture outlines only: the synthetic replacement for US-FEDERAL does not cover it.
    await addContractor("Stranded", -97.74, 30.27);
    const federal: BoundaryTarget = { ...FRANKLIN, jurisdictionCode: "US-FEDERAL", adminLevel: 0 };

    await expect(loadBoundaries(pool, [FRANKLIN, federal], archives(), { dryRun: false })).rejects.toThrow(
      /contractor "Stranded".*lies outside every loaded jurisdiction boundary/,
    );
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM jurisdiction_boundaries WHERE source = 'authoritative'");
    expect(rows[0].n).toBe(0);
  });
});
