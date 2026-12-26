/**
 * Reading and writing requirements for the operator screens.
 *
 * The matching itself lives in `capability.ts` (pure) and `sourcing.ts` (persistence). This module
 * is only what the pages need: the register, one requirement in full with its ranked supply
 * options, and the two decisions a person makes about an intimation.
 *
 * One rule shows up repeatedly below: **an intimation is approved or withheld, never edited.** The
 * draft is what the matching produced; changing it in place would mean the record no longer shows
 * what the system actually proposed.
 */
import type { Pool } from "pg";
import type { RequirementAttribute } from "@/lib/products/compatibility";
import { describeConflicts, findConflicts } from "@/lib/research/approval-guard";
import type { CapabilityVerdict, GapType } from "@/lib/suppliers/capability";

export interface RequirementSummary {
  id: string;
  label: string;
  quantityUnits: number | null;
  neededBy: string | null;
  status: "open" | "sourcing" | "closed";
  drivenBy: string | null;
  drivenByTitle: string | null;
  enforcementDate: string | null;
  /** Counts by verdict, so the register says whether anybody can actually supply it. */
  direct: number;
  adaptable: number;
  integrable: number;
  /** Intimations written but not yet decided. */
  draftedIntimations: number;
  createdAt: Date;
}

/**
 * The register.
 *
 * Dates come back as text on purpose: a DATE column arrives as a JS Date at local midnight, and
 * formatting that with `toISOString` reports the previous day anywhere east of Greenwich. For a
 * regulatory deadline that is the wrong date, not a rounding error.
 */
export async function listRequirements(
  pool: Pool,
  limit = 100,
  onlyId: string | null = null,
): Promise<RequirementSummary[]> {
  const { rows } = await pool.query<{
    id: string;
    label: string;
    quantity_units: number | null;
    needed_by: string | null;
    status: RequirementSummary["status"];
    policy_code: string | null;
    policy_title: string | null;
    enforcement_date: string | null;
    direct: string;
    adaptable: string;
    integrable: string;
    drafted: string;
    created_at: Date;
  }>(
    `SELECT r.id, r.label, r.quantity_units, r.needed_by::text AS needed_by, r.status,
            p.policy_code, p.title AS policy_title, p.enforcement_date::text AS enforcement_date,
            r.created_at,
            (SELECT count(*) FROM requirement_matches m WHERE m.requirement_id = r.id AND m.verdict = 'direct')::text AS direct,
            (SELECT count(*) FROM requirement_matches m WHERE m.requirement_id = r.id AND m.verdict = 'adaptable')::text AS adaptable,
            (SELECT count(*) FROM requirement_matches m WHERE m.requirement_id = r.id AND m.verdict = 'integrable')::text AS integrable,
            (SELECT count(*) FROM requirement_intimations i
               JOIN requirement_matches m ON m.id = i.match_id
              WHERE m.requirement_id = r.id AND i.status = 'drafted')::text AS drafted
       FROM requirements r
       LEFT JOIN regulatory_policies p ON p.id = r.regulatory_policy_id
      WHERE ($2::uuid IS NULL OR r.id = $2::uuid)
      -- Open work first. Sorting the status text itself put 'closed' before 'open', so a hundred
      -- closed requirements pushed every live one off the list.
      ORDER BY CASE r.status WHEN 'open' THEN 0 WHEN 'sourcing' THEN 1 ELSE 2 END,
               r.needed_by NULLS LAST, r.created_at DESC
      LIMIT $1`,
    [limit, onlyId],
  );

  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    quantityUnits: row.quantity_units,
    neededBy: row.needed_by,
    status: row.status,
    drivenBy: row.policy_code,
    drivenByTitle: row.policy_title,
    enforcementDate: row.enforcement_date,
    direct: Number(row.direct),
    adaptable: Number(row.adaptable),
    integrable: Number(row.integrable),
    draftedIntimations: Number(row.drafted),
    createdAt: row.created_at,
  }));
}

export interface SupplyOption {
  matchId: string;
  counterpartyId: string;
  supplier: string;
  verdict: CapabilityVerdict;
  leadTimeWeeks: number | null;
  score: number;
  gaps: Array<{
    key: string;
    label: string;
    gapType: GapType;
    effort: string;
    adaptation: string;
    required: string;
    offered: string;
    severity: "blocking" | "advisory";
  }>;
  intimation: {
    id: string;
    urgency: "immediate" | "soon" | "enquiry";
    subject: string;
    body: string;
    status: "drafted" | "approved" | "sent" | "withheld";
    approvedBy: string | null;
    approvalReason: string | null;
    withheldReason: string | null;
  } | null;
}

export interface RequirementDetail extends RequirementSummary {
  description: string | null;
  attributes: RequirementAttribute[];
  jurisdiction: string | null;
  options: SupplyOption[];
  /** Suppliers assessed and found genuinely unable — shown as a count, not a list. */
  incapableCount: number;
}

export async function getRequirement(pool: Pool, id: string): Promise<RequirementDetail | null> {
  // Ask for this one requirement; finding it in a capped list made the 501st a "not found" page.
  const [summary] = await listRequirements(pool, 1, id);
  if (summary === undefined) return null;

  const base = await pool.query<{
    description: string | null;
    attributes: RequirementAttribute[];
    jurisdiction: string | null;
  }>("SELECT description, attributes, jurisdiction FROM requirements WHERE id = $1::uuid", [id]);

  const options = await pool.query<{
    match_id: string;
    counterparty_id: string;
    supplier: string;
    verdict: CapabilityVerdict;
    lead_time_weeks: string | null;
    score: string;
    gaps: SupplyOption["gaps"];
    intimation_id: string | null;
    urgency: SupplyOption["intimation"] extends null ? never : "immediate" | "soon" | "enquiry";
    subject: string | null;
    body: string | null;
    intimation_status: "drafted" | "approved" | "sent" | "withheld" | null;
    approved_by: string | null;
    approval_reason: string | null;
    withheld_reason: string | null;
  }>(
    // Incapable suppliers are excluded here and counted separately: a list of firms who cannot make
    // it is noise, but the fact that twelve were considered is worth knowing.
    `SELECT m.id AS match_id, m.counterparty_id, c.legal_name AS supplier, m.verdict,
            m.lead_time_weeks::text AS lead_time_weeks, m.score::text AS score, m.gaps,
            i.id AS intimation_id, i.urgency, i.subject, i.body, i.status AS intimation_status,
            i.approved_by, i.approval_reason, i.withheld_reason
       FROM requirement_matches m
       JOIN counterparties c ON c.id = m.counterparty_id
       LEFT JOIN requirement_intimations i ON i.match_id = m.id
      WHERE m.requirement_id = $1::uuid AND m.verdict <> 'incapable'
      ORDER BY CASE m.verdict
                 WHEN 'direct' THEN 0 WHEN 'adaptable' THEN 1
                 WHEN 'integrable' THEN 2 ELSE 3 END,
               m.lead_time_weeks NULLS LAST, m.score DESC`,
    [id],
  );

  const incapable = await pool.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM requirement_matches WHERE requirement_id = $1::uuid AND verdict = 'incapable'",
    [id],
  );

  return {
    ...summary,
    description: base.rows[0]?.description ?? null,
    attributes: base.rows[0]?.attributes ?? [],
    jurisdiction: base.rows[0]?.jurisdiction ?? null,
    incapableCount: Number(incapable.rows[0].n),
    options: options.rows.map((row) => ({
      matchId: row.match_id,
      counterpartyId: row.counterparty_id,
      supplier: row.supplier,
      verdict: row.verdict,
      leadTimeWeeks: row.lead_time_weeks === null ? null : Number(row.lead_time_weeks),
      score: Number(row.score),
      gaps: row.gaps ?? [],
      intimation:
        row.intimation_id === null
          ? null
          : {
              id: row.intimation_id,
              urgency: row.urgency,
              subject: row.subject ?? "",
              body: row.body ?? "",
              status: row.intimation_status ?? "drafted",
              approvedBy: row.approved_by,
              approvalReason: row.approval_reason,
              withheldReason: row.withheld_reason,
            },
    })),
  };
}

export interface CreateRequirementInput {
  label: string;
  description?: string;
  attributes: RequirementAttribute[];
  quantityUnits?: number;
  neededBy?: string;
  regulatoryPolicyId?: string;
  jurisdiction?: string;
  createdBy: string;
}

export async function createRequirement(pool: Pool, input: CreateRequirementInput): Promise<string> {
  if (input.attributes.length === 0) {
    throw new Error(
      "A requirement with no specification matches everybody equally, which is the same as matching nobody. Add at least one attribute.",
    );
  }

  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO requirements
       (label, description, attributes, quantity_units, needed_by, regulatory_policy_id, jurisdiction, created_by)
     VALUES ($1, $2, $3::jsonb, $4, $5::date, $6::uuid, $7, $8)
     RETURNING id`,
    [
      input.label.trim(),
      input.description?.trim() || null,
      JSON.stringify(input.attributes),
      input.quantityUnits ?? null,
      input.neededBy ?? null,
      input.regulatoryPolicyId ?? null,
      input.jurisdiction?.trim() || null,
      input.createdBy,
    ],
  );
  return rows[0].id;
}

/**
 * Approve or withhold a drafted intimation.
 *
 * Only a draft can be decided: re-approving something already approved, or quietly reversing a
 * withholding, would erase why the current state is current. Withholding demands a reason, because
 * "we chose not to contact this supplier" is the sort of decision somebody asks about later.
 *
 * Approval is refused while a claim in the draft contradicts our own records (a quantity changed after
 * drafting, a rule's date corrected). That is checked live, inside the approving transaction, against
 * the database layer only; stale, unverified and could-not-check claims do not block, and no register
 * is contacted. An approver may override with `overrideConflicts` and a written reason, recorded in
 * `approval_overrides`; the reason is also stored as the approval's reason, so it is a label.
 *
 * Approval can also be refused by the database if the counterparty has no current clear screening
 * result — that gate lives in a trigger and is not restated here.
 */
export interface DecideOptions {
  /**
   * Approve even though a claim in the draft contradicts our records. Only honoured together with a
   * written reason, and the override is recorded (who, when, why, which claim) in `approval_overrides`.
   */
  overrideConflicts?: boolean;
}

export async function decideIntimation(
  pool: Pool,
  intimationId: string,
  decision: "approved" | "withheld",
  decidedBy: string,
  reason?: string,
  options: DecideOptions = {},
): Promise<void> {
  if (decidedBy.trim() === "") throw new Error("A decision must name who made it.");
  if (decision === "withheld" && (reason === undefined || reason.trim() === "")) {
    throw new Error("Withholding an intimation needs a reason — somebody will ask why this supplier was skipped.");
  }

  // A blank reason is "none given" and is stored as NULL, never as an empty string, so the column has
  // one way of saying nothing was written.
  const trimmed = reason?.trim() ? reason.trim() : null;
  const notADraft = "That intimation is not a draft any more — its decision has already been made.";

  // `status` is varchar(10); without the casts Postgres deduces varchar from the assignment and
  // text from the comparisons, then refuses the statement for deducing two types for one parameter.
  const decide = `UPDATE requirement_intimations
        SET status = $2::text,
            approved_by = CASE WHEN $2::text = 'approved' THEN $3::text ELSE approved_by END,
            approval_reason = CASE WHEN $2::text = 'approved' THEN $4::text ELSE approval_reason END,
            withheld_reason = CASE WHEN $2::text = 'withheld' THEN $4::text ELSE withheld_reason END
      WHERE id = $1::uuid AND status::text = 'drafted'`;

  // Withholding is always allowed: declining to send can never put a wrong claim in front of anyone.
  if (decision === "withheld") {
    const { rowCount } = await pool.query(decide, [intimationId, decision, decidedBy, trimmed]);
    if (rowCount === 0) throw new Error(notADraft);
    return;
  }

  // Approval: check the claims against the records as they stand *now*, in the same transaction that
  // records the decision, so a record cannot change between the check and the approval. Database
  // layer only: no register is contacted here.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(
      "SELECT 1 FROM requirement_intimations WHERE id = $1::uuid AND status::text = 'drafted' FOR UPDATE",
      [intimationId],
    );
    if (locked.rowCount === 0) throw new Error(notADraft);

    const conflicts = await findConflicts(client, intimationId);
    if (conflicts.length > 0) {
      if (options.overrideConflicts !== true) {
        throw new Error(
          `Cannot approve: ${describeConflicts(conflicts)}. Correct the record or re-draft, ` +
            "or approve with an override and a written reason.",
        );
      }
      if (trimmed === null) {
        throw new Error("Approving over a conflict needs a written reason, which is recorded with who and when.");
      }
      for (const conflict of conflicts) {
        await client.query(
          `INSERT INTO approval_overrides
             (intimation_id, claim_key, claim_text, claimed_value, found_value, detail, reason, overridden_by)
           VALUES ($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text)`,
          [intimationId, conflict.claimKey, conflict.claimText, conflict.claimedValue, conflict.foundValue, conflict.detail, trimmed, decidedBy],
        );
      }
    }

    const { rowCount } = await client.query(decide, [intimationId, decision, decidedBy, trimmed]);
    if (rowCount === 0) throw new Error(notADraft);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface PolicyOption {
  id: string;
  policyCode: string;
  title: string;
  enforcementDate: string;
}

/** Regulations available to cite as the driver of a requirement. */
export async function listPolicies(pool: Pool): Promise<PolicyOption[]> {
  const { rows } = await pool.query<{
    id: string;
    policy_code: string;
    title: string;
    enforcement_date: string;
  }>(
    `SELECT id, policy_code, title, enforcement_date::text AS enforcement_date
       FROM regulatory_policies ORDER BY enforcement_date DESC LIMIT 100`,
  );
  return rows.map((row) => ({
    id: row.id,
    policyCode: row.policy_code,
    title: row.title,
    enforcementDate: row.enforcement_date,
  }));
}
