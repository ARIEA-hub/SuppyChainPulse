/**
 * Sourcing a requirement against the supplier base (migration 0020).
 *
 * The behaviours that matter: a regulation-driven requirement reaches suppliers who could adapt,
 * not only those who already match; re-running is safe; and an intimation cannot be approved for a
 * counterparty the screening gate would refuse — drafted, yes; sent, never.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@/lib/logger";
import { loadCapabilities, sourceRequirement } from "@/lib/suppliers/sourcing";
import { createTestPool, hasTestDb, recordFixtureScreening, resetSchema, truncateAll } from "../helpers/db";

const SPEC = [
  {
    key: "flow_rate",
    label: "Flow rate",
    comparator: "at_least",
    expected: { type: "number", value: 30, unit: "m3/h" },
    severity: "blocking",
  },
  {
    key: "wetted_material",
    label: "Wetted material",
    comparator: "one_of",
    expected: { type: "list", values: ["SS316"] },
    severity: "blocking",
  },
];

describe.skipIf(!hasTestDb)("sourcing a requirement", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await truncateAll(pool);
    await pool.query("TRUNCATE requirements, supplier_capabilities, counterparties CASCADE");
  });

  async function supplier(options: {
    name: string;
    materials: string[];
    flowMax?: number;
    certifications?: string[];
    canIntegrate?: boolean;
    contractorId?: string;
  }): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO counterparties (legal_name, country_code, role, contractor_id)
       VALUES ($1, 'IND', 'supplier', $2::uuid) RETURNING id`,
      [options.name, options.contractorId ?? null],
    );
    const counterpartyId = rows[0].id;

    const capability = await pool.query<{ id: string }>(
      `INSERT INTO supplier_capabilities
         (counterparty_id, trades, processes, certifications, can_integrate, updated_by)
       VALUES ($1::uuid, ARRAY['cnc_machining'], ARRAY['welding_tig'], $2::text[], $3, 'test')
       RETURNING id`,
      [counterpartyId, options.certifications ?? ["CE", "ISO 9001"], options.canIntegrate ?? false],
    );

    await pool.query(
      `INSERT INTO capability_envelopes (capability_id, attribute_key, kind, min_value, max_value, unit)
       VALUES ($1::uuid, 'flow_rate', 'range', 5, $2::numeric, 'l/min')`,
      [capability.rows[0].id, options.flowMax ?? 2000],
    );
    await pool.query(
      `INSERT INTO capability_envelopes (capability_id, attribute_key, kind, set_values)
       VALUES ($1::uuid, 'wetted_material', 'set', $2::text[])`,
      [capability.rows[0].id, options.materials],
    );
    return counterpartyId;
  }

  async function requirement(options: { policyId?: string; quantity?: number } = {}): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO requirements (label, attributes, quantity_units, needed_by, regulatory_policy_id, created_by)
       VALUES ('Chloride-service circulation pump', $1::jsonb, $2, current_date + 60, $3::uuid, 'Amit')
       RETURNING id`,
      [JSON.stringify(SPEC), options.quantity ?? 400, options.policyId ?? null],
    );
    return rows[0].id;
  }

  describe("loading capabilities", () => {
    it("assembles envelopes onto their supplier", async () => {
      await supplier({ name: "Exact Match Engineering", materials: ["SS316"] });

      const capabilities = await loadCapabilities(pool);

      expect(capabilities).toHaveLength(1);
      expect(capabilities[0].envelopes.flow_rate).toEqual({ kind: "range", min: 5, max: 2000, unit: "l/min" });
      expect(capabilities[0].envelopes.wetted_material).toEqual({ kind: "set", values: ["SS316"] });
    });

    it("can narrow by trade without that becoming a filter on merit", async () => {
      await supplier({ name: "Machinist", materials: ["SS316"] });

      expect(await loadCapabilities(pool, { trades: ["cnc_machining"] })).toHaveLength(1);
      expect(await loadCapabilities(pool, { trades: ["roofing"] })).toHaveLength(0);
      // No trades given means assess everyone, which is right when a requirement crosses trades.
      expect(await loadCapabilities(pool, { trades: [] })).toHaveLength(1);
    });
  });

  describe("matching", () => {
    it("finds the exact supplier and the one who could adapt", async () => {
      await supplier({ name: "Exact Match Engineering", materials: ["SS316"] });
      await supplier({ name: "Low Carbon Only", materials: ["SS316L"] });
      await supplier({ name: "Too Small", materials: ["SS316"], flowMax: 100 });

      const result = await sourceRequirement(pool, await requirement(), { logger: silentLogger });

      expect(result.assessed).toBe(3);
      expect(result.direct).toBe(1);
      // The adaptable one is the point: a grade swap, not a catalogue hit.
      expect(result.adaptable).toBe(1);
      expect(result.incapable).toBe(1);
    });

    it("stores the gap and what would close it, not just a verdict", async () => {
      await supplier({ name: "Low Carbon Only", materials: ["SS316L"] });

      const requirementId = await requirement();
      await sourceRequirement(pool, requirementId, { logger: silentLogger });

      const { rows } = await pool.query<{ verdict: string; gaps: Array<{ key: string; adaptation: string }> }>(
        "SELECT verdict, gaps FROM requirement_matches WHERE requirement_id = $1::uuid",
        [requirementId],
      );
      expect(rows[0].verdict).toBe("adaptable");
      const materialGap = rows[0].gaps.find((gap) => gap.key === "wetted_material");
      expect(materialGap?.adaptation).toMatch(/316L/);
    });

    it("re-running updates the match rather than duplicating it", async () => {
      await supplier({ name: "Exact Match Engineering", materials: ["SS316"] });
      const requirementId = await requirement();

      await sourceRequirement(pool, requirementId, { logger: silentLogger });
      await sourceRequirement(pool, requirementId, { logger: silentLogger });

      const { rows } = await pool.query<{ n: string }>(
        "SELECT count(*) AS n FROM requirement_matches WHERE requirement_id = $1::uuid",
        [requirementId],
      );
      expect(Number(rows[0].n)).toBe(1);
    });

    it("moves the requirement to sourcing", async () => {
      await supplier({ name: "Exact Match Engineering", materials: ["SS316"] });
      const requirementId = await requirement();

      await sourceRequirement(pool, requirementId, { logger: silentLogger });

      const { rows } = await pool.query<{ status: string }>("SELECT status FROM requirements WHERE id = $1::uuid", [
        requirementId,
      ]);
      expect(rows[0].status).toBe("sourcing");
    });
  });

  describe("intimations", () => {
    it("drafts one per contactable supplier and none for the incapable", async () => {
      await supplier({ name: "Exact Match Engineering", materials: ["SS316"] });
      await supplier({ name: "Low Carbon Only", materials: ["SS316L"] });
      await supplier({ name: "Too Small", materials: ["SS316"], flowMax: 100 });

      const result = await sourceRequirement(pool, await requirement(), { logger: silentLogger });

      expect(result.intimationsDrafted).toBe(2);
      const { rows } = await pool.query<{ urgency: string; subject: string; status: string }>(
        "SELECT urgency, subject, status FROM requirement_intimations ORDER BY urgency",
      );
      expect(rows).toHaveLength(2);
      // Nothing is sent, ever, by this system.
      expect(rows.every((row) => row.status === "drafted")).toBe(true);
    });

    it("tells an adaptable supplier what to change", async () => {
      await supplier({ name: "Low Carbon Only", materials: ["SS316L"] });

      await sourceRequirement(pool, await requirement(), { logger: silentLogger });

      const { rows } = await pool.query<{ body: string; urgency: string }>(
        "SELECT body, urgency FROM requirement_intimations",
      );
      expect(rows[0].urgency).toBe("soon");
      expect(rows[0].body).toMatch(/What would need to change/);
      expect(rows[0].body).toMatch(/Wetted material/);
    });

    it("names the regulation when one is driving the demand", async () => {
      const policy = await pool.query<{ id: string }>(
        `INSERT INTO regulatory_policies (policy_code, title, jurisdiction, affected_trades, enforcement_date)
         VALUES ('TEST_SCRUBBER', 'Stack emissions limit for stationary sources', 'US-FEDERAL',
                 ARRAY['hvac'], DATE '2027-06-30')
         RETURNING id`,
      );
      await supplier({ name: "Exact Match Engineering", materials: ["SS316"] });

      await sourceRequirement(pool, await requirement({ policyId: policy.rows[0].id }), { logger: silentLogger });

      const { rows } = await pool.query<{ body: string }>("SELECT body FROM requirement_intimations");
      expect(rows[0].body).toMatch(/Stack emissions limit/);
      expect(rows[0].body).toMatch(/2027-06-30/);
      // The point of naming it: everyone will need this at the same moment.
      expect(rows[0].body).toMatch(/affect the whole market at once/);
    });

    it("refuses to approve an intimation for an unscreened counterparty", async () => {
      const contractorId = (
        await pool.query<{ id: string }>(
          `INSERT INTO contractors (company_name, primary_trade, location_point, contact_email, is_active)
           VALUES ('Unscreened Works', 'cnc_machining',
                   ST_SetSRID(ST_MakePoint(-83, 40), 4326)::geography, 'u@demo.example', TRUE)
           RETURNING id`,
        )
      ).rows[0].id;

      await supplier({ name: "Unscreened Works", materials: ["SS316"], contractorId });
      const result = await sourceRequirement(pool, await requirement(), { logger: silentLogger });

      // Drafting is fine; the gate bites on approval.
      expect(result.intimationsDrafted).toBe(1);
      expect(result.blockedByScreening).toBe(1);
      await expect(
        pool.query("UPDATE requirement_intimations SET status = 'approved', approved_by = 'Amit'"),
      ).rejects.toThrow(/no current clear screening result/);

      // Once screened, the same approval goes through.
      await recordFixtureScreening(pool, contractorId, "clear");
      await expect(
        pool.query("UPDATE requirement_intimations SET status = 'approved', approved_by = 'Amit'"),
      ).resolves.toBeTruthy();
    });

    it("requires a reason to withhold one", async () => {
      await supplier({ name: "Exact Match Engineering", materials: ["SS316"] });
      await sourceRequirement(pool, await requirement(), { logger: silentLogger });

      await expect(
        pool.query("UPDATE requirement_intimations SET status = 'withheld'"),
      ).rejects.toMatchObject({ constraint: "intimation_withholding_explained" });
    });
  });

  describe("the supply options view", () => {
    it("ranks who to ring first", async () => {
      await supplier({ name: "Low Carbon Only", materials: ["SS316L"] });
      await supplier({ name: "Exact Match Engineering", materials: ["SS316"] });
      await supplier({ name: "Too Small", materials: ["SS316"], flowMax: 100 });

      await sourceRequirement(pool, await requirement(), { logger: silentLogger });

      const { rows } = await pool.query<{ supplier: string; verdict: string }>(
        "SELECT supplier, verdict FROM requirement_supply_options",
      );
      expect(rows[0]).toMatchObject({ supplier: "Exact Match Engineering", verdict: "direct" });
      expect(rows[1]).toMatchObject({ supplier: "Low Carbon Only", verdict: "adaptable" });
      // The incapable supplier is not an option and is not listed.
      expect(rows.map((row) => row.supplier)).not.toContain("Too Small");
    });
  });
});
