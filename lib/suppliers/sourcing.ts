/**
 * Running a requirement against the supplier base, and drafting what to tell each of them.
 *
 * The pure assessment lives in `capability.ts`; this is the part that reads capabilities out of the
 * database, persists the match, and drafts an intimation per supplier worth contacting.
 *
 * One rule governs the whole file: **nothing is sent.** Intimations are drafted and held at
 * `drafted`, and the database refuses to let one be approved or sent for a counterparty without a
 * current clear denied-party result. Drafting a message to a sanctioned party would be the exact
 * failure the screening gate exists to prevent, so the gate is reused rather than restated.
 */
import type { Pool, PoolClient } from "pg";
import type { Requirement, RequirementAttribute } from "@/lib/products/compatibility";
import {
  buildIntimations,
  rankSuppliers,
  type CapabilityAssessment,
  type CapabilityEnvelope,
  type SupplierCapability,
} from "@/lib/suppliers/capability";
import { consoleLogger, type Logger } from "@/lib/logger";

interface CapabilityRow {
  capability_id: string;
  counterparty_id: string;
  legal_name: string;
  trades: string[];
  processes: string[];
  subcontracted_processes: string[];
  certifications: string[];
  monthly_capacity_units: number | null;
  can_integrate: boolean;
}

interface EnvelopeRow {
  capability_id: string;
  attribute_key: string;
  kind: "range" | "set" | "boolean";
  min_value: string | null;
  max_value: string | null;
  unit: string | null;
  set_values: string[] | null;
  bool_value: boolean | null;
}

function toEnvelope(row: EnvelopeRow): CapabilityEnvelope | null {
  if (row.kind === "range" && row.min_value !== null && row.max_value !== null && row.unit !== null) {
    return { kind: "range", min: Number(row.min_value), max: Number(row.max_value), unit: row.unit };
  }
  if (row.kind === "set" && row.set_values !== null) return { kind: "set", values: row.set_values };
  if (row.kind === "boolean" && row.bool_value !== null) return { kind: "boolean", value: row.bool_value };
  return null;
}

/**
 * Load supplier capabilities, optionally narrowed to the trades a requirement plausibly needs.
 *
 * Narrowing by trade is an optimisation, not a filter on merit: pass no trades and every supplier
 * is assessed, which is the right thing to do when a requirement crosses trade boundaries or when
 * the trade tagging is thin.
 */
export async function loadCapabilities(
  db: Pick<Pool | PoolClient, "query">,
  options: { trades?: string[] } = {},
): Promise<SupplierCapability[]> {
  const { rows } = await db.query<CapabilityRow>(
    `SELECT sc.id AS capability_id, sc.counterparty_id, c.legal_name, sc.trades, sc.processes,
            sc.subcontracted_processes, sc.certifications, sc.monthly_capacity_units, sc.can_integrate
       FROM supplier_capabilities sc
       JOIN counterparties c ON c.id = sc.counterparty_id
      WHERE c.is_active
        AND ($1::text[] IS NULL OR sc.trades && $1::text[])
      ORDER BY c.legal_name`,
    [options.trades === undefined || options.trades.length === 0 ? null : options.trades],
  );
  if (rows.length === 0) return [];

  const envelopes = await db.query<EnvelopeRow>(
    `SELECT capability_id, attribute_key, kind, min_value, max_value, unit, set_values, bool_value
       FROM capability_envelopes
      WHERE capability_id = ANY ($1::uuid[])`,
    [rows.map((row) => row.capability_id)],
  );

  const byCapability = new Map<string, Record<string, CapabilityEnvelope>>();
  for (const row of envelopes.rows) {
    const envelope = toEnvelope(row);
    if (envelope === null) continue;
    const existing = byCapability.get(row.capability_id) ?? {};
    existing[row.attribute_key] = envelope;
    byCapability.set(row.capability_id, existing);
  }

  return rows.map((row) => ({
    supplierId: row.counterparty_id,
    supplierName: row.legal_name,
    trades: row.trades,
    processes: row.processes,
    subcontractedProcesses: row.subcontracted_processes,
    certifications: row.certifications,
    monthlyCapacityUnits: row.monthly_capacity_units ?? undefined,
    canIntegrate: row.can_integrate,
    envelopes: byCapability.get(row.capability_id) ?? {},
  }));
}

export interface StoredRequirement {
  id: string;
  label: string;
  attributes: RequirementAttribute[];
  quantityUnits: number | null;
  neededBy: Date | null;
  regulatoryDriver: string | null;
}

export async function loadRequirement(
  db: Pick<Pool | PoolClient, "query">,
  requirementId: string,
): Promise<StoredRequirement | null> {
  const { rows } = await db.query<{
    id: string;
    label: string;
    attributes: RequirementAttribute[];
    quantity_units: number | null;
    needed_by: Date | null;
    policy_code: string | null;
    policy_title: string | null;
    /** Read as text on purpose — see the query. */
    enforcement_date: string | null;
  }>(
    // enforcement_date is cast to text deliberately. A DATE column arrives as a JS Date at LOCAL
    // midnight, so formatting it with toISOString() in any zone east of Greenwich reports the
    // previous day — 2027-06-30 becomes 2027-06-29. For a regulatory deadline that is not a
    // rounding error, it is the wrong date in a letter to a supplier.
    `SELECT r.id, r.label, r.attributes, r.quantity_units, r.needed_by,
            p.policy_code, p.title AS policy_title, p.enforcement_date::text AS enforcement_date
       FROM requirements r
       LEFT JOIN regulatory_policies p ON p.id = r.regulatory_policy_id
      WHERE r.id = $1::uuid`,
    [requirementId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];

  return {
    id: row.id,
    label: row.label,
    attributes: row.attributes,
    quantityUnits: row.quantity_units,
    neededBy: row.needed_by,
    // Phrased for the message: a rule with a date is the reason the whole market will move.
    regulatoryDriver:
      row.policy_title === null
        ? null
        : `${row.policy_title}${row.enforcement_date === null ? "" : ` taking effect on ${row.enforcement_date}`}`,
  };
}

export interface SourcingResult {
  requirementId: string;
  assessed: number;
  direct: number;
  adaptable: number;
  integrable: number;
  indeterminate: number;
  incapable: number;
  intimationsDrafted: number;
  /** Suppliers who could not be written to because screening would refuse it. */
  blockedByScreening: number;
  assessments: CapabilityAssessment[];
}

/**
 * Assess every supplier against a requirement, store the matches, and draft the intimations.
 *
 * Re-running is safe and is the expected thing to do when a capability changes: matches are
 * upserted on (requirement, counterparty). An intimation already drafted is left alone rather than
 * rewritten, because somebody may already be acting on it.
 */
export async function sourceRequirement(
  pool: Pool,
  requirementId: string,
  options: { logger?: Logger; narrowByTrades?: string[] } = {},
): Promise<SourcingResult> {
  const logger = options.logger ?? consoleLogger;
  const requirement = await loadRequirement(pool, requirementId);
  if (requirement === null) throw new Error(`No requirement ${requirementId}`);

  const capabilities = await loadCapabilities(pool, { trades: options.narrowByTrades });
  const neededInWeeks =
    requirement.neededBy === null
      ? undefined
      : Math.max(Math.round((requirement.neededBy.getTime() - Date.now()) / (7 * 86_400_000)), 0);

  const spec: Requirement = {
    requirementId: requirement.id,
    label: requirement.label,
    attributes: requirement.attributes,
  };

  const assessments = rankSuppliers(spec, capabilities, {
    quantity: requirement.quantityUnits ?? undefined,
    neededInWeeks,
  });

  const intimations = buildIntimations(assessments, {
    requirementLabel: requirement.label,
    quantity: requirement.quantityUnits ?? undefined,
    neededInWeeks,
    neededBy: requirement.neededBy ?? undefined,
    regulatoryDriver: requirement.regulatoryDriver ?? undefined,
  });
  const intimationBySupplier = new Map(intimations.map((entry) => [entry.supplierId, entry]));

  const client = await pool.connect();
  let drafted = 0;
  let blockedByScreening = 0;

  try {
    await client.query("BEGIN");

    for (const assessment of assessments) {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO requirement_matches
           (requirement_id, counterparty_id, verdict, lead_time_weeks, score, gaps)
         VALUES ($1::uuid, $2::uuid, $3, $4::numeric, $5::numeric, $6::jsonb)
         ON CONFLICT (requirement_id, counterparty_id) DO UPDATE SET
           verdict = EXCLUDED.verdict,
           lead_time_weeks = EXCLUDED.lead_time_weeks,
           score = EXCLUDED.score,
           gaps = EXCLUDED.gaps,
           assessed_at = clock_timestamp()
         RETURNING id`,
        [
          requirement.id,
          assessment.supplierId,
          assessment.verdict,
          Number.isFinite(assessment.leadTimeWeeks) ? assessment.leadTimeWeeks : null,
          assessment.score,
          JSON.stringify(assessment.gaps),
        ],
      );
      const matchId = rows[0].id;

      const intimation = intimationBySupplier.get(assessment.supplierId);
      if (intimation === undefined) continue;

      // Drafting is always allowed; the gate bites on approval and dispatch. Counting the ones that
      // could not currently be sent tells an operator what to fix before the campaign, not after.
      // Only a counterparty LINKED to a contractor can be blocked: that is exactly what the trigger
      // checks. `contractor_screening_ok(NULL)` is false rather than null, so testing it without the
      // link first reported every unlinked supplier as blocked — five out of six, all wrongly.
      const screening = await client.query<{ blocked: boolean }>(
        `SELECT c.contractor_id IS NOT NULL AND NOT contractor_screening_ok(c.contractor_id) AS blocked
           FROM counterparties c WHERE c.id = $1::uuid`,
        [assessment.supplierId],
      );
      if (screening.rows[0]?.blocked === true) blockedByScreening += 1;

      const inserted = await client.query(
        `INSERT INTO requirement_intimations (match_id, urgency, subject, body)
         VALUES ($1::uuid, $2, $3, $4)
         ON CONFLICT (match_id) DO NOTHING`,
        [matchId, intimation.urgency, intimation.subject, intimation.message],
      );
      drafted += inserted.rowCount ?? 0;
    }

    await client.query("UPDATE requirements SET status = 'sourcing' WHERE id = $1::uuid AND status = 'open'", [
      requirement.id,
    ]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  const count = (verdict: CapabilityAssessment["verdict"]) =>
    assessments.filter((assessment) => assessment.verdict === verdict).length;

  const result: SourcingResult = {
    requirementId: requirement.id,
    assessed: assessments.length,
    direct: count("direct"),
    adaptable: count("adaptable"),
    integrable: count("integrable"),
    indeterminate: count("indeterminate"),
    incapable: count("incapable"),
    intimationsDrafted: drafted,
    blockedByScreening,
    assessments,
  };

  logger.info("Requirement sourced", {
    requirementId: requirement.id,
    assessed: result.assessed,
    direct: result.direct,
    adaptable: result.adaptable,
    drafted,
    blockedByScreening,
  });

  return result;
}
