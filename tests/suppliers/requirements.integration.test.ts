/**
 * The requirements register and the supply-options screen read from the database on every request,
 * so the things worth pinning down here are the ones a type-checker cannot see: that dates survive
 * the trip without shifting a day, that a decision is recorded against the person who made it, and
 * that the counts shown to a buyer mean what the screen says they mean.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@/lib/logger";
import {
  createRequirement,
  decideIntimation,
  getRequirement,
  listPolicies,
  listRequirements,
} from "@/lib/suppliers/requirements";
import { sourceRequirement } from "@/lib/suppliers/sourcing";
import { createTestPool, hasTestDb, resetSchema, truncateAll } from "../helpers/db";

const SPEC = [
  {
    key: "flow_rate",
    label: "Flow rate",
    comparator: "at_least" as const,
    expected: { type: "number" as const, value: 30, unit: "m3/h" },
    severity: "blocking" as const,
  },
  {
    key: "wetted_material",
    label: "Wetted material",
    comparator: "one_of" as const,
    expected: { type: "list" as const, values: ["SS316"] },
    severity: "blocking" as const,
  },
];

describe.skipIf(!hasTestDb)("the requirements register", () => {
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

  async function supplier(name: string, materials: string[], flowMax = 2000): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO counterparties (legal_name, country_code, role)
       VALUES ($1, 'IND', 'supplier') RETURNING id`,
      [name],
    );
    const capability = await pool.query<{ id: string }>(
      `INSERT INTO supplier_capabilities
         (counterparty_id, trades, processes, certifications, can_integrate, updated_by)
       VALUES ($1::uuid, ARRAY['cnc_machining'], ARRAY['welding_tig'], ARRAY['CE','ISO 9001'], FALSE, 'test')
       RETURNING id`,
      [rows[0].id],
    );
    await pool.query(
      `INSERT INTO capability_envelopes (capability_id, attribute_key, kind, min_value, max_value, unit)
       VALUES ($1::uuid, 'flow_rate', 'range', 5, $2::numeric, 'l/min')`,
      [capability.rows[0].id, flowMax],
    );
    await pool.query(
      `INSERT INTO capability_envelopes (capability_id, attribute_key, kind, set_values)
       VALUES ($1::uuid, 'wetted_material', 'set', $2::text[])`,
      [capability.rows[0].id, materials],
    );
    return rows[0].id;
  }

  function newRequirement(overrides: Partial<Parameters<typeof createRequirement>[1]> = {}): Promise<string> {
    return createRequirement(pool, {
      label: "Chloride-service circulation pump",
      description: "Scrubber loop, coastal site",
      attributes: SPEC,
      quantityUnits: 400,
      neededBy: "2027-03-31",
      createdBy: "Amit",
      ...overrides,
    });
  }

  describe("recording one", () => {
    it("refuses a requirement with no specification", async () => {
      await expect(newRequirement({ attributes: [] })).rejects.toThrow(/at least one attribute/);
    });

    it("reads back the date that was entered, not the day before it", async () => {
      // A DATE column arriving as a JS Date is midnight *local*, and toISOString() then reports the
      // previous day for anywhere east of UTC. The query casts to text so this cannot happen.
      const id = await newRequirement({ neededBy: "2027-03-31" });

      expect((await getRequirement(pool, id))?.neededBy).toBe("2027-03-31");
      expect((await listRequirements(pool))[0].neededBy).toBe("2027-03-31");
    });

    it("lists open work before closed, and still opens a requirement past the list cap", async () => {
      const oldClosed = await newRequirement({ label: "old closed" });
      await pool.query("UPDATE requirements SET status = 'closed' WHERE id = $1::uuid", [oldClosed]);
      const open = await newRequirement({ label: "live one" });

      const [first] = await listRequirements(pool, 1);
      expect(first.id).toBe(open);
      // Closed ones sort last and a small cap cuts them, not the open one.
      expect((await listRequirements(pool, 1)).map((r) => r.status)).toEqual(["open"]);
      expect((await getRequirement(pool, oldClosed))?.status).toBe("closed");
    });

    it("returns null for an id that is not there", async () => {
      expect(await getRequirement(pool, "00000000-0000-0000-0000-000000000000")).toBeNull();
    });
  });

  describe("what the register shows", () => {
    it("counts the verdicts a buyer is deciding between", async () => {
      await supplier("Exact Match Engineering", ["SS316"]);
      await supplier("Low Carbon Only", ["SS316L"]);
      await supplier("Too Small", ["SS316"], 100);
      const id = await newRequirement();
      await sourceRequirement(pool, id, { logger: silentLogger });

      const [row] = await listRequirements(pool);
      expect(row).toMatchObject({ direct: 1, adaptable: 1, integrable: 0, status: "sourcing" });
      // The incapable supplier is counted nowhere, but two drafts are waiting on somebody.
      expect(row.draftedIntimations).toBe(2);
    });

    it("shows nothing assessed before sourcing has run", async () => {
      await supplier("Exact Match Engineering", ["SS316"]);
      await newRequirement();

      const [row] = await listRequirements(pool);
      expect(row).toMatchObject({ status: "open", direct: 0, adaptable: 0, draftedIntimations: 0 });
    });
  });

  describe("the supply options", () => {
    it("puts the supplier who can ship first at the top and keeps the incapable off the list", async () => {
      await supplier("Low Carbon Only", ["SS316L"]);
      await supplier("Exact Match Engineering", ["SS316"]);
      await supplier("Too Small", ["SS316"], 100);
      const id = await newRequirement();
      await sourceRequirement(pool, id, { logger: silentLogger });

      const detail = await getRequirement(pool, id);
      expect(detail?.options.map((option) => option.supplier)).toEqual([
        "Exact Match Engineering",
        "Low Carbon Only",
      ]);
      // Assessed and genuinely unable is a different statement from not assessed, so it is counted.
      expect(detail?.incapableCount).toBe(1);
    });

    it("carries the drafted message so it can be read before it is approved", async () => {
      await supplier("Low Carbon Only", ["SS316L"]);
      const id = await newRequirement();
      await sourceRequirement(pool, id, { logger: silentLogger });

      const option = (await getRequirement(pool, id))?.options[0];
      expect(option?.intimation).toMatchObject({ status: "drafted", approvedBy: null });
      expect(option?.intimation?.body).toMatch(/What would need to change/);
    });
  });

  describe("deciding an intimation", () => {
    async function oneDraft(): Promise<string> {
      await supplier("Exact Match Engineering", ["SS316"]);
      const id = await newRequirement();
      await sourceRequirement(pool, id, { logger: silentLogger });
      const option = (await getRequirement(pool, id))?.options[0];
      if (option?.intimation == null) throw new Error("expected a drafted intimation");
      return option.intimation.id;
    }

    it("records who approved it", async () => {
      // `status` is varchar(10): without explicit casts Postgres deduces two types for the same
      // parameter and rejects the statement outright, so this covers the statement running at all.
      const intimationId = await oneDraft();
      await decideIntimation(pool, intimationId, "approved", "Amit");

      const { rows } = await pool.query<{ status: string; approved_by: string | null }>(
        "SELECT status, approved_by FROM requirement_intimations WHERE id = $1::uuid",
        [intimationId],
      );
      expect(rows[0]).toEqual({ status: "approved", approved_by: "Amit" });
    });

    it("records why it was withheld and leaves no approver on it", async () => {
      const intimationId = await oneDraft();
      await decideIntimation(pool, intimationId, "withheld", "Amit", "Capacity committed elsewhere");

      const { rows } = await pool.query<{ status: string; approved_by: string | null; withheld_reason: string }>(
        "SELECT status, approved_by, withheld_reason FROM requirement_intimations WHERE id = $1::uuid",
        [intimationId],
      );
      expect(rows[0]).toEqual({
        status: "withheld",
        approved_by: null,
        withheld_reason: "Capacity committed elsewhere",
      });
    });

    it("will not withhold without a reason", async () => {
      const intimationId = await oneDraft();
      await expect(decideIntimation(pool, intimationId, "withheld", "Amit", "  ")).rejects.toThrow(/needs a reason/);
    });

    it("will not accept an unattributed decision", async () => {
      const intimationId = await oneDraft();
      await expect(decideIntimation(pool, intimationId, "approved", " ")).rejects.toThrow(/name who made it/);
    });

    it("refuses to decide the same intimation twice", async () => {
      const intimationId = await oneDraft();
      await decideIntimation(pool, intimationId, "approved", "Amit");

      await expect(decideIntimation(pool, intimationId, "withheld", "Amit", "changed my mind")).rejects.toThrow(
        /not a draft any more/,
      );
    });
  });

  describe("screening", () => {
    it("does not report a supplier as blocked when no screened contractor is attached to it", async () => {
      // contractor_screening_ok(NULL) is false rather than null, so testing it without checking the
      // link first reported every unlinked supplier as blocked — which is not what the trigger does.
      await supplier("Exact Match Engineering", ["SS316"]);
      const result = await sourceRequirement(pool, await newRequirement(), { logger: silentLogger });

      expect(result.blockedByScreening).toBe(0);
    });
  });

  describe("the policies offered when recording a requirement", () => {
    it("offers the ones with a deadline to plan against", async () => {
      await pool.query(
        `INSERT INTO regulatory_policies (policy_code, title, jurisdiction, affected_trades, enforcement_date)
         VALUES ('TEST_SCRUBBER', 'Stack emissions limit', 'US-FEDERAL', ARRAY['hvac'], DATE '2027-06-30')`,
      );

      const policies = await listPolicies(pool);
      expect(policies[0]).toMatchObject({ policyCode: "TEST_SCRUBBER", enforcementDate: "2027-06-30" });
    });
  });
});
