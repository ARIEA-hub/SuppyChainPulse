import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analysePlace, findPlaces } from "@/lib/data/load";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

describe.skipIf(!hasTestDb)("port data loading", () => {
  let pool: Pool;
  let portId: string;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
    portId = (
      await pool.query<{ id: string }>(
        `INSERT INTO ports (portwatch_id, port_name, country, locode, location)
         VALUES ('p1', 'Rotterdam', 'Netherlands', 'NLRTM', ST_GeogFromText('POINT(4.4 51.9)')),
                ('p2', '100% Test_Port', 'Nowhere', NULL, ST_GeogFromText('POINT(0 0)'))
         RETURNING id::text`,
      )
    ).rows[0].id;
    await pool.query(
      `INSERT INTO port_daily_activity (port_id, activity_date, import_tonnes, export_tonnes, portcalls, retrieved_at)
       SELECT $1::uuid, d::date, 100, 50, 10, d::date + 2 FROM generate_series('2026-01-05'::date, '2026-03-01'::date, '1 day') d`,
      [portId],
    );
  });
  afterAll(async () => {
    await pool.end();
  });

  it("finds a port by name or by LOCODE, case-insensitively", async () => {
    expect((await findPlaces(pool, "rotter"))[0].name).toBe("Rotterdam");
    expect((await findPlaces(pool, "nlrtm"))[0].name).toBe("Rotterdam");
  });

  it("treats % and _ in the query as text, not wildcards", async () => {
    expect(await findPlaces(pool, "%")).toHaveLength(1); // only the port whose name contains a literal %
    expect(await findPlaces(pool, "_")).toHaveLength(1);
  });

  it("returns nothing for an empty query", async () => {
    expect(await findPlaces(pool, "  ")).toEqual([]);
  });

  it("analyses a stored series and counts early-vintage rows", async () => {
    const { analysis, points } = await analysePlace(pool, { kind: "port", id: portId, name: "Rotterdam", country: null }, { asOf: "2026-03-05" });
    expect(points).toHaveLength(56);
    expect(points[0].value).toBe(150);
    expect(analysis.checks.find((c) => c.question.includes("final"))?.concern).toBe(true);
  });
});
