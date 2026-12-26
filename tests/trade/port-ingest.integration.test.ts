import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { upsertPortActivity } from "@/lib/trade/port-ingest";
import type { PortActivityRecord } from "@/lib/trade/portwatch";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

const record = (over: Partial<PortActivityRecord> = {}): PortActivityRecord => ({
  portwatchId: "p1",
  activityDate: "2026-02-01",
  portcalls: 10,
  portcallsContainer: 4,
  portcallsDryBulk: 3,
  portcallsGeneralCargo: 1,
  portcallsRoro: 1,
  portcallsTanker: 1,
  portcallsCargo: 9,
  importTonnes: 100,
  importContainer: 40,
  importDryBulk: 30,
  importGeneralCargo: 10,
  importRoro: 10,
  importTanker: 10,
  exportTonnes: 50,
  exportContainer: 20,
  exportDryBulk: 15,
  exportGeneralCargo: 5,
  exportRoro: 5,
  exportTanker: 5,
  ...over,
});

describe.skipIf(!hasTestDb)("port activity upsert", () => {
  let pool: Pool;
  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
    await pool.query(
      `INSERT INTO ports (portwatch_id, port_name, country, location)
       VALUES ('p1', 'Test Port', 'Nowhere', ST_GeogFromText('POINT(0 0)'))`,
    );
  });
  afterAll(async () => {
    await pool.end();
  });

  const write = async (rows: PortActivityRecord[]) => {
    const client = await pool.connect();
    try {
      return await upsertPortActivity(client, rows);
    } finally {
      client.release();
    }
  };

  it("stores export_tanker, which the first version dropped", async () => {
    await write([record()]);
    const { rows } = await pool.query("SELECT export_tanker FROM port_daily_activity");
    expect(rows[0].export_tanker).toBe(5);
  });

  it("replaces every count when PortWatch revises a day, not just the headline three", async () => {
    await write([record({ portcallsTanker: 6, importTanker: 60, exportTanker: 7, exportContainer: 22 })]);
    const { rows } = await pool.query(
      "SELECT portcalls_tanker, import_tanker, export_tanker, export_container FROM port_daily_activity",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ portcalls_tanker: 6, import_tanker: 60, export_tanker: 7, export_container: 22 });
  });
});
