/** Fixtures for tests that need a requirement with a drafted intimation. */
import type { Pool } from "pg";
import { silentLogger } from "@/lib/logger";
import { createRequirement, getRequirement } from "@/lib/suppliers/requirements";
import { sourceRequirement } from "@/lib/suppliers/sourcing";

export const SPEC = [
  { key: "flow_rate", label: "Flow rate", comparator: "at_least" as const, expected: { type: "number" as const, value: 30, unit: "m3/h" }, severity: "blocking" as const },
  { key: "wetted_material", label: "Wetted material", comparator: "one_of" as const, expected: { type: "list" as const, values: ["SS316"] }, severity: "blocking" as const },
];

export async function addSupplier(pool: Pool, name: string, materials: string[], flowMax = 2000): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO counterparties (legal_name, country_code, role) VALUES ($1, 'IND', 'supplier') RETURNING id",
    [name],
  );
  const capability = await pool.query<{ id: string }>(
    `INSERT INTO supplier_capabilities (counterparty_id, trades, processes, certifications, can_integrate, updated_by)
     VALUES ($1::uuid, ARRAY['cnc_machining'], ARRAY['welding_tig'], ARRAY['CE','ISO 9001'], FALSE, 'test') RETURNING id`,
    [rows[0].id],
  );
  await pool.query(
    "INSERT INTO capability_envelopes (capability_id, attribute_key, kind, min_value, max_value, unit) VALUES ($1::uuid, 'flow_rate', 'range', 5, $2::numeric, 'l/min')",
    [capability.rows[0].id, flowMax],
  );
  await pool.query(
    "INSERT INTO capability_envelopes (capability_id, attribute_key, kind, set_values) VALUES ($1::uuid, 'wetted_material', 'set', $2::text[])",
    [capability.rows[0].id, materials],
  );
  return rows[0].id;
}

/** One requirement, one supplier that fits exactly, sourced: returns the requirement and its draft. */
export async function draftOne(
  pool: Pool,
  overrides: Partial<Parameters<typeof createRequirement>[1]> = {},
): Promise<{ requirementId: string; intimationId: string }> {
  await addSupplier(pool, "Exact Match Engineering", ["SS316"]);
  const requirementId = await createRequirement(pool, {
    label: "Chloride-service circulation pump",
    description: "Scrubber loop, coastal site",
    attributes: SPEC,
    quantityUnits: 400,
    neededBy: "2027-03-31",
    createdBy: "Amit",
    ...overrides,
  });
  await sourceRequirement(pool, requirementId, { logger: silentLogger });
  const intimation = (await getRequirement(pool, requirementId))?.options[0]?.intimation;
  if (intimation == null) throw new Error("expected a drafted intimation");
  return { requirementId, intimationId: intimation.id };
}
