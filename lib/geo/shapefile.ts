/**
 * Minimal, dependency-free reader for zipped ESRI shapefiles, enough to load official boundary files
 * (US Census TIGER/Line, ABS ASGS) into PostGIS without GDAL on the host or in the database image.
 *
 * Scope, deliberately narrow:
 *   - ZIP: stored or deflated entries, no ZIP64 (boundary archives are well under 4 GB).
 *   - SHP: Polygon (5), PolygonZ (15) and PolygonM (25); only X/Y are read. Null shapes are kept as
 *     records with no rings so they stay aligned with the DBF.
 *   - DBF: character and numeric fields, decoded as UTF-8 (TIGER and ABS ship a .cpg saying so).
 *
 * Rings are returned as-is. Deciding which ring is a hole is left to PostGIS (`ST_BuildArea`), which
 * handles nested islands and lakes by even-odd nesting instead of trusting ring orientation.
 */
import { inflateRawSync } from "node:zlib";

export type Ring = Array<[x: number, y: number]>;

export interface ShapeRecord {
  attributes: Record<string, string>;
  /** Every ring of the polygon, outer boundaries and holes alike. Empty for a null shape. */
  rings: Ring[];
}

export interface Shapefile {
  records: ShapeRecord[];
  /** Well-known-text coordinate system from the .prj, used to confirm the datum. */
  projection: string;
}

/** Entries of a ZIP archive, keyed by lower-cased file name. */
export function readZip(archive: Buffer): Map<string, Buffer> {
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let offset = archive.length - 22; offset >= Math.max(0, archive.length - 65_557); offset--) {
    if (archive.readUInt32LE(offset) === EOCD) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a ZIP archive (no end-of-central-directory record)");

  const entries = archive.readUInt16LE(eocd + 10);
  let cursor = archive.readUInt32LE(eocd + 16);
  const files = new Map<string, Buffer>();
  for (let index = 0; index < entries; index++) {
    if (archive.readUInt32LE(cursor) !== 0x02014b50) throw new Error("corrupt ZIP central directory");
    const method = archive.readUInt16LE(cursor + 10);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const nameLength = archive.readUInt16LE(cursor + 28);
    const extraLength = archive.readUInt16LE(cursor + 30);
    const commentLength = archive.readUInt16LE(cursor + 32);
    const localHeader = archive.readUInt32LE(cursor + 42);
    const name = archive.toString("utf8", cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;

    if (compressedSize === 0xffffffff) throw new Error(`ZIP64 entry ${name} is not supported`);
    if (archive.readUInt32LE(localHeader) !== 0x04034b50) throw new Error(`corrupt ZIP local header for ${name}`);
    const dataStart = localHeader + 30 + archive.readUInt16LE(localHeader + 26) + archive.readUInt16LE(localHeader + 28);
    const data = archive.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) files.set(name.toLowerCase(), Buffer.from(data));
    else if (method === 8) files.set(name.toLowerCase(), inflateRawSync(data));
    else throw new Error(`ZIP entry ${name} uses unsupported compression method ${method}`);
  }
  return files;
}

const POLYGON_TYPES = new Set([5, 15, 25]);

export function readShp(shp: Buffer): Ring[][] {
  if (shp.readInt32BE(0) !== 9994) throw new Error("not a shapefile (bad .shp file code)");
  const shapeType = shp.readInt32LE(32);
  if (!POLYGON_TYPES.has(shapeType)) throw new Error(`expected a polygon shapefile, got shape type ${shapeType}`);

  const end = shp.readInt32BE(24) * 2;
  const shapes: Ring[][] = [];
  let offset = 100;
  while (offset + 8 <= end) {
    const contentLength = shp.readInt32BE(offset + 4) * 2;
    const content = offset + 8;
    const recordType = shp.readInt32LE(content);
    if (recordType === 0) {
      shapes.push([]);
    } else {
      if (!POLYGON_TYPES.has(recordType)) throw new Error(`unexpected shape type ${recordType} in record ${shapes.length}`);
      const numParts = shp.readInt32LE(content + 36);
      const numPoints = shp.readInt32LE(content + 40);
      const partsAt = content + 44;
      const pointsAt = partsAt + numParts * 4;
      const rings: Ring[] = [];
      for (let part = 0; part < numParts; part++) {
        const first = shp.readInt32LE(partsAt + part * 4);
        const last = part + 1 < numParts ? shp.readInt32LE(partsAt + (part + 1) * 4) : numPoints;
        const ring: Ring = [];
        for (let point = first; point < last; point++) {
          const at = pointsAt + point * 16;
          ring.push([shp.readDoubleLE(at), shp.readDoubleLE(at + 8)]);
        }
        rings.push(ring);
      }
      shapes.push(rings);
    }
    offset = content + contentLength;
  }
  return shapes;
}

export function readDbf(dbf: Buffer): Array<Record<string, string>> {
  const recordCount = dbf.readUInt32LE(4);
  const headerLength = dbf.readUInt16LE(8);
  const recordLength = dbf.readUInt16LE(10);

  const fields: Array<{ name: string; length: number }> = [];
  for (let at = 32; dbf[at] !== 0x0d; at += 32) {
    const rawName = dbf.subarray(at, at + 11);
    const nul = rawName.indexOf(0);
    fields.push({ name: rawName.toString("latin1", 0, nul < 0 ? 11 : nul), length: dbf[at + 16] });
  }

  const records: Array<Record<string, string>> = [];
  for (let index = 0; index < recordCount; index++) {
    let at = headerLength + index * recordLength + 1; // skip the deletion flag
    const record: Record<string, string> = {};
    for (const field of fields) {
      record[field.name] = dbf.toString("utf8", at, at + field.length).trim();
      at += field.length;
    }
    records.push(record);
  }
  return records;
}

/** Read the single shapefile inside a ZIP archive. */
export function readZippedShapefile(archive: Buffer): Shapefile {
  const files = readZip(archive);
  const pick = (extension: string) => {
    const matches = [...files.keys()].filter((name) => name.endsWith(extension));
    if (matches.length !== 1) throw new Error(`expected exactly one ${extension} in the archive, found ${matches.length}`);
    return files.get(matches[0]) as Buffer;
  };
  const shapes = readShp(pick(".shp"));
  const attributes = readDbf(pick(".dbf"));
  if (shapes.length !== attributes.length) {
    throw new Error(`.shp has ${shapes.length} records but .dbf has ${attributes.length}`);
  }
  return {
    records: shapes.map((rings, index) => ({ rings, attributes: attributes[index] })),
    projection: pick(".prj").toString("utf8"),
  };
}

/** Rings as a WKT MULTILINESTRING, the input `ST_BuildArea` turns into polygons with holes. */
export function ringsToWkt(rings: readonly Ring[]): string {
  if (rings.length === 0) throw new Error("cannot build a boundary from a shape with no rings");
  return `MULTILINESTRING(${rings.map((ring) => `(${ring.map(([x, y]) => `${x} ${y}`).join(",")})`).join(",")})`;
}
