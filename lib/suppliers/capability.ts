/**
 * Can this supplier make this, and if not quite, what would have to change?
 *
 * A catalogue match finds suppliers who already list the exact item. That is a small fraction of
 * the ones who could actually supply it, and in a shortage it is the wrong fraction — the firm with
 * the right machines, the right material experience and no listing is often faster to qualify than
 * the one whose catalogue matches and whose order book is full.
 *
 * So the model here is a **process envelope** rather than a product list: the dimensional range the
 * machines can hold, the materials the shop actually works, the processes it owns, the tolerances
 * it can achieve, the certifications it holds and the volume it can absorb. A requirement is then
 * assessed against that envelope, and every gap is classified by what it would take to close:
 *
 *   * `within_envelope`      — already inside what they do. No change needed.
 *   * `material_substitution` — a grade they work that is an acceptable stand-in, with direction
 *                               respected: 316 substitutes for 304, never the reverse in corrosive
 *                               service, because the molybdenum is the whole point.
 *   * `process_missing`      — they lack a process but could subcontract or assemble it.
 *   * `certification_missing` — capable in metal, not yet approved on paper. Usually the longest
 *                               lead time of all and the one most often underestimated.
 *   * `capacity_short`       — they can make it and not enough of it in time.
 *   * `hard_limit`           — physics or the machine envelope says no. No amount of willingness
 *                               puts a two-metre part through a 1.8-metre machine.
 *
 * The distinction that makes this useful is between **"no"** and **"not as things stand"**. Only
 * `hard_limit` is a real no.
 */
import { convert, isKnownUnit, unitDimension, UnknownUnitError } from "@/lib/products/units";
import type { Requirement, RequirementAttribute, SpecValue } from "@/lib/products/compatibility";

export type GapType =
  | "within_envelope"
  /** Just beyond the stated maximum: usually fixturing rather than a new machine. */
  | "marginal_overshoot"
  | "material_substitution"
  | "process_missing"
  | "certification_missing"
  | "capacity_short"
  | "hard_limit"
  | "unknown";

/** What closing the gap would actually take. Drives the lead time and who to call first. */
export type AdaptationEffort = "none" | "minor" | "retooling" | "qualification" | "investment" | "impossible";

export const EFFORT_LEAD_TIME_WEEKS: Record<AdaptationEffort, number> = {
  none: 0,
  minor: 1,
  retooling: 4,
  // Certification and first-article approval dominate every other lead time, and are routinely
  // planned as if they were paperwork.
  qualification: 16,
  investment: 32,
  impossible: Number.POSITIVE_INFINITY,
};

export interface NumericEnvelope {
  kind: "range";
  min: number;
  max: number;
  unit: string;
}

export interface SetEnvelope {
  kind: "set";
  values: string[];
}

export interface BooleanEnvelope {
  kind: "boolean";
  value: boolean;
}

export type CapabilityEnvelope = NumericEnvelope | SetEnvelope | BooleanEnvelope;

export interface SupplierCapability {
  supplierId: string;
  supplierName: string;
  /** Trade slugs from the shared vocabulary. */
  trades: string[];
  /** Processes owned in-house: cnc_5_axis, casting, welding_tig, injection_moulding… */
  processes: string[];
  /** Processes they routinely subcontract — the difference between cannot and does not. */
  subcontractedProcesses?: string[];
  /** What the shop can hold, keyed by the same attribute keys a requirement uses. */
  envelopes: Record<string, CapabilityEnvelope>;
  certifications: string[];
  /** Units a month they could devote to one order. */
  monthlyCapacityUnits?: number;
  /** True when they assemble bought-in parts — relevant to `integrable`. */
  canIntegrate?: boolean;
}

/**
 * Directed material substitutions, with the reason.
 *
 * Direction matters and is the thing most substitution tables get wrong. SS316 contains molybdenum
 * and resists chlorides that pit SS304, so offering 316 where 304 was specified is an upgrade and
 * offering 304 where 316 was specified is a failure in service. Each entry below is one-way.
 */
export interface Substitution {
  from: string;
  to: string;
  /** True when it is an upgrade and safe without review. */
  safeUpgrade: boolean;
  note: string;
}

export const MATERIAL_SUBSTITUTIONS: Substitution[] = [
  {
    from: "ss304",
    to: "ss316",
    safeUpgrade: true,
    note: "316 adds molybdenum and resists chlorides better than 304. Dearer, never weaker.",
  },
  {
    from: "ss304",
    to: "ss316l",
    safeUpgrade: true,
    note: "316L is 316 with lower carbon, preferred where the part is welded.",
  },
  {
    from: "ss316",
    to: "ss316l",
    safeUpgrade: true,
    note: "Lower carbon resists sensitisation at welds; mechanically near-identical.",
  },
  {
    from: "ss316l",
    to: "ss316",
    safeUpgrade: false,
    note: "Higher carbon can sensitise at welds. Acceptable for unwelded parts only — needs review.",
  },
  {
    from: "ss316",
    to: "ss304",
    safeUpgrade: false,
    note: "304 lacks molybdenum and pits in chlorides. Only where the service is known to be benign.",
  },
  {
    from: "carbon_steel",
    to: "ss304",
    safeUpgrade: true,
    note: "Stainless for carbon steel is a corrosion upgrade; check weight and cost, not strength.",
  },
  {
    from: "aluminium_6061",
    to: "aluminium_6082",
    safeUpgrade: true,
    note: "6082 is slightly stronger and common in Europe; broadly interchangeable structurally.",
  },
  {
    from: "aluminium_6082",
    to: "aluminium_6061",
    safeUpgrade: true,
    note: "Common substitution in either direction for general structural use.",
  },
];

function normaliseMaterial(value: string): string {
  const compact = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "")
    .replace("stainlesssteel", "ss")
    .replace("aisi", "")
    .replace("uns", "");
  // "AISI 316" reduces to "316", which is the same grade as "SS316" and must compare equal to it.
  return /^\d{3}l?$/.test(compact) ? `ss${compact}` : compact;
}

export function findSubstitution(required: string, offered: string): Substitution | null {
  const from = normaliseMaterial(required);
  const to = normaliseMaterial(offered);
  return MATERIAL_SUBSTITUTIONS.find((entry) => normaliseMaterial(entry.from) === from && normaliseMaterial(entry.to) === to) ?? null;
}

export interface CapabilityGap {
  key: string;
  label: string;
  gapType: GapType;
  effort: AdaptationEffort;
  /** What the supplier would have to do. */
  adaptation: string;
  required: string;
  offered: string;
  /** Blocking requirements decide the verdict; advisory ones only affect ranking. */
  severity: "blocking" | "advisory";
}

export type CapabilityVerdict = "direct" | "adaptable" | "integrable" | "incapable" | "indeterminate";

export interface CapabilityAssessment {
  supplierId: string;
  supplierName: string;
  verdict: CapabilityVerdict;
  /** Weeks before they could ship, driven by the slowest adaptation. */
  leadTimeWeeks: number;
  gaps: CapabilityGap[];
  /** Gaps that need action, worst first. */
  blockingGaps: CapabilityGap[];
  /** For ranking within a verdict. */
  score: number;
  /** One sentence for the person deciding who to ring. */
  summary: string;
}

function describe(value: SpecValue): string {
  switch (value.type) {
    case "number":
      return `${value.value}${value.unit === undefined ? "" : ` ${value.unit}`}`;
    case "range":
      return `${value.min}–${value.max}${value.unit === undefined ? "" : ` ${value.unit}`}`;
    case "text":
      return value.value;
    case "list":
      return value.values.join(", ");
    case "boolean":
      return value.value ? "yes" : "no";
  }
}

function describeEnvelope(envelope: CapabilityEnvelope): string {
  switch (envelope.kind) {
    case "range":
      return `${envelope.min}–${envelope.max} ${envelope.unit}`;
    case "set":
      return envelope.values.join(", ");
    case "boolean":
      return envelope.value ? "yes" : "no";
  }
}

/** Convert a required numeric into the envelope's unit, or null when the dimensions differ. */
function requiredIn(value: SpecValue, unit: string): number | null {
  if (value.type !== "number") return null;
  if (value.unit === undefined) return value.value;
  if (!isKnownUnit(value.unit) || !isKnownUnit(unit)) throw new UnknownUnitError(value.unit);
  if (unitDimension(value.unit) !== unitDimension(unit)) return null;
  return convert(value.value, value.unit, unit);
}

function assessAttribute(attribute: RequirementAttribute, capability: SupplierCapability): CapabilityGap {
  const envelope = capability.envelopes[attribute.key];
  const base = {
    key: attribute.key,
    label: attribute.label,
    required: describe(attribute.expected),
    severity: attribute.severity,
  };

  if (envelope === undefined) {
    return {
      ...base,
      gapType: "unknown",
      effort: "qualification",
      offered: "not stated",
      adaptation: `Ask whether they can hold ${attribute.label.toLowerCase()}. Unstated is not the same as unable — most shops have never been asked.`,
    };
  }

  const offered = describeEnvelope(envelope);

  // Numeric: inside the envelope, or beyond what the machines can physically do.
  if (envelope.kind === "range") {
    let required: number | null;
    try {
      required = requiredIn(attribute.expected, envelope.unit);
    } catch {
      return { ...base, gapType: "unknown", effort: "qualification", offered, adaptation: "The units could not be compared; confirm with the supplier." };
    }
    if (required === null) {
      return { ...base, gapType: "unknown", effort: "qualification", offered, adaptation: "The requirement and the capability measure different quantities; confirm which is meant." };
    }
    if (required >= envelope.min && required <= envelope.max) {
      return { ...base, gapType: "within_envelope", effort: "none", offered, adaptation: "Already inside what they do." };
    }
    // Within a tenth above the top of the envelope is usually fixturing, not a new machine.
    const marginal = required > envelope.max && required <= envelope.max * 1.1;
    return {
      ...base,
      gapType: marginal ? "marginal_overshoot" : "hard_limit",
      effort: marginal ? "retooling" : "impossible",
      offered,
      adaptation: marginal
        ? `Just beyond their stated maximum (${envelope.max} ${envelope.unit}). Often reachable with different fixturing — worth the call.`
        : `${describe(attribute.expected)} is outside their envelope of ${offered}. This is a machine limit, not a willingness problem.`,
    };
  }

  if (envelope.kind === "boolean") {
    const wanted = attribute.expected.type === "boolean" ? attribute.expected.value : true;
    return envelope.value === wanted
      ? { ...base, gapType: "within_envelope", effort: "none", offered, adaptation: "Matches." }
      : { ...base, gapType: "process_missing", effort: "investment", offered, adaptation: `They do not offer this.` };
  }

  // Set: materials, finishes, certifications.
  const offeredValues = envelope.values.map((value) => value.trim().toLowerCase());
  const wanted =
    attribute.expected.type === "list"
      ? attribute.expected.values
      : attribute.expected.type === "text"
        ? [attribute.expected.value]
        : [];

  if (wanted.length === 0) {
    return { ...base, gapType: "unknown", effort: "qualification", offered, adaptation: "The requirement is not a value this capability can be compared against." };
  }

  if (attribute.comparator === "includes_all") {
    const missing = wanted.filter((item) => !offeredValues.includes(item.trim().toLowerCase()));
    if (missing.length === 0) {
      return { ...base, gapType: "within_envelope", effort: "none", offered, adaptation: "All present." };
    }
    // Certifications are the classic "capable but not approved" case.
    const isCertification = /cert|approval|iso|ce\b|asme|api/i.test(attribute.key + attribute.label);
    return {
      ...base,
      gapType: isCertification ? "certification_missing" : "process_missing",
      effort: isCertification ? "qualification" : "retooling",
      offered,
      adaptation: isCertification
        ? `Missing ${missing.join(", ")}. Capable in metal, not yet approved on paper — plan the audit lead time, it is the longest one here.`
        : `Missing ${missing.join(", ")}. Could be subcontracted or added.`,
    };
  }

  // one_of / equals: a direct hit, or a material they do work that stands in.
  const direct = wanted.some((item) => offeredValues.includes(item.trim().toLowerCase()));
  if (direct) {
    return { ...base, gapType: "within_envelope", effort: "none", offered, adaptation: "Already offered." };
  }

  for (const required of wanted) {
    for (const candidate of envelope.values) {
      const substitution = findSubstitution(required, candidate);
      if (substitution !== null) {
        return {
          ...base,
          gapType: "material_substitution",
          effort: substitution.safeUpgrade ? "minor" : "qualification",
          offered,
          adaptation: substitution.safeUpgrade
            ? `Offer ${candidate} instead of ${required}. ${substitution.note}`
            : `${candidate} could stand in for ${required}, but needs engineering review first. ${substitution.note}`,
        };
      }
    }
  }

  return {
    ...base,
    gapType: "process_missing",
    effort: "retooling",
    offered,
    adaptation: `They work ${offered}, not ${wanted.join(" or ")}. Adding it is a tooling and qualification question.`,
  };
}

export interface AssessmentInput {
  requirement: Requirement;
  capability: SupplierCapability;
  /** Units needed, for the capacity check. */
  quantity?: number;
  /** Weeks until it is needed, for the lead-time check. */
  neededInWeeks?: number;
}

/**
 * Assess one supplier against one requirement.
 *
 * The verdict is driven by blocking gaps only. `integrable` is reported when the supplier cannot
 * make everything themselves but assembles bought-in parts — in a shortage that is a real route to
 * supply and the one a catalogue search never surfaces.
 */
export function assessCapability(input: AssessmentInput): CapabilityAssessment {
  const { requirement, capability } = input;
  const gaps = requirement.attributes.map((attribute) => assessAttribute(attribute, capability));

  if (input.quantity !== undefined && capability.monthlyCapacityUnits !== undefined) {
    const weeks = input.neededInWeeks ?? 4;
    const deliverable = (capability.monthlyCapacityUnits * weeks) / 4.345;
    if (deliverable < input.quantity) {
      gaps.push({
        key: "capacity",
        label: "Capacity",
        gapType: "capacity_short",
        effort: "investment",
        required: `${input.quantity} units in ${weeks} weeks`,
        offered: `${Math.floor(deliverable)} units in that time`,
        adaptation: `They can make it, not that many that fast. Split the order, extend the date, or add a second source.`,
        severity: "blocking",
      });
    }
  }

  const blocking = gaps.filter((gap) => gap.severity === "blocking");
  const hardLimits = blocking.filter((gap) => gap.gapType === "hard_limit");
  const unknowns = blocking.filter((gap) => gap.gapType === "unknown");
  // Effort is the honest test: anything that is not already possible needs work, whatever the gap
  // is labelled. Keying this off the label once let a four-week retooling job report as "direct".
  const needsWork = blocking.filter(
    (gap) => gap.effort !== "none" && gap.gapType !== "unknown" && gap.gapType !== "hard_limit",
  );

  let verdict: CapabilityVerdict;
  if (hardLimits.length > 0) {
    // One real machine limit, but an assembler can still buy the part in and integrate it.
    verdict = capability.canIntegrate === true ? "integrable" : "incapable";
  } else if (unknowns.length > 0 && needsWork.length === 0) {
    verdict = "indeterminate";
  } else if (needsWork.length > 0 || unknowns.length > 0) {
    verdict = "adaptable";
  } else {
    verdict = "direct";
  }

  const leadTimeWeeks = gaps.reduce((slowest, gap) => {
    const weeks = EFFORT_LEAD_TIME_WEEKS[gap.effort];
    return Number.isFinite(weeks) ? Math.max(slowest, weeks) : slowest;
  }, 0);

  const weight = (gap: CapabilityGap) => (gap.severity === "blocking" ? 3 : 1);
  const total = gaps.reduce((sum, gap) => sum + weight(gap), 0);
  const earned = gaps.reduce((sum, gap) => sum + (gap.effort === "none" ? weight(gap) : 0), 0);

  return {
    supplierId: capability.supplierId,
    supplierName: capability.supplierName,
    verdict,
    leadTimeWeeks,
    gaps,
    blockingGaps: blocking.filter((gap) => gap.effort !== "none"),
    score: total === 0 ? 1 : earned / total,
    summary: summarise(verdict, capability.supplierName, leadTimeWeeks, blocking),
  };
}

function summarise(
  verdict: CapabilityVerdict,
  name: string,
  leadTimeWeeks: number,
  blocking: CapabilityGap[],
): string {
  const worst = blocking.find((gap) => gap.effort !== "none");
  switch (verdict) {
    case "direct":
      return `${name} can make this as specified today.`;
    case "adaptable":
      return `${name} could supply this in about ${leadTimeWeeks} weeks. ${worst?.adaptation ?? ""}`.trim();
    case "integrable":
      return `${name} cannot make all of it, but assembles bought-in parts and could integrate it.`;
    case "indeterminate":
      return `${name} may well be able to — the datasheet is silent on ${worst?.label.toLowerCase() ?? "a key attribute"}. Worth a call.`;
    case "incapable":
      return `${name} is outside the envelope for ${worst?.label.toLowerCase() ?? "this requirement"}, and that is a machine limit.`;
  }
}

const VERDICT_ORDER: Record<CapabilityVerdict, number> = {
  direct: 0,
  adaptable: 1,
  integrable: 2,
  indeterminate: 3,
  incapable: 4,
};

/**
 * Rank suppliers for a requirement.
 *
 * Direct first, then adaptable by lead time — because in a shortage the question is not who is the
 * best fit but who can ship soonest. Within equal lead times, the closer fit wins.
 */
export function rankSuppliers(
  requirement: Requirement,
  capabilities: readonly SupplierCapability[],
  options: { quantity?: number; neededInWeeks?: number } = {},
): CapabilityAssessment[] {
  return capabilities
    .map((capability) => assessCapability({ requirement, capability, ...options }))
    .sort(
      (a, b) =>
        VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] ||
        a.leadTimeWeeks - b.leadTimeWeeks ||
        b.score - a.score,
    );
}

/**
 * Who should be told, and what to tell them.
 *
 * Everybody who is not hard-limited is worth contacting, but they are not worth contacting with the
 * same message. A direct supplier needs a volume warning; an adaptable one needs to know precisely
 * what to change and that the lead time for it has been thought about; an indeterminate one needs a
 * question, not a purchase order.
 */
export interface Intimation {
  supplierId: string;
  supplierName: string;
  verdict: CapabilityVerdict;
  urgency: "immediate" | "soon" | "enquiry";
  subject: string;
  /** The specific thing this supplier needs to hear. */
  message: string;
  leadTimeWeeks: number;
}

/**
 * The needed-by date as `YYYY-MM-DD`.
 *
 * A string is taken as given if it is already a calendar date. A `Date` is read in LOCAL time: node-pg
 * returns a DATE column as local midnight, so the local calendar day is the stored day, and reading
 * it in UTC would report the previous day anywhere east of Greenwich (a known trap in this codebase).
 */
export function formatNeededBy(value: Date | string): string | null {
  if (typeof value === "string") return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
  if (Number.isNaN(value.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

export function buildIntimations(
  assessments: readonly CapabilityAssessment[],
  context: {
    requirementLabel: string;
    quantity?: number;
    /** Accepted for compatibility; no longer quoted. An interval is only true on the day it is written. */
    neededInWeeks?: number;
    /** The date it is needed by. Quoted as an absolute date; with none recorded, no deadline is stated. */
    neededBy?: Date | string;
    regulatoryDriver?: string;
  },
): Intimation[] {
  const volume = context.quantity === undefined ? "significant volume" : `${context.quantity} units`;
  // "Within 23 weeks" is true on the day it is drafted and false once the draft has sat a while, and
  // nothing re-checks it. A date does not age. With no date recorded nothing is said, never a default.
  const neededOn = context.neededBy === undefined ? null : formatNeededBy(context.neededBy);
  const deadline = neededOn === null ? "" : ` by ${neededOn}`;
  const driver =
    context.regulatoryDriver === undefined
      ? ""
      : ` This demand is driven by ${context.regulatoryDriver}, so it will affect the whole market at once rather than one buyer.`;

  return assessments
    .filter((assessment) => assessment.verdict !== "incapable")
    .map((assessment) => {
      const common = `${context.requirementLabel}: ${volume}${deadline}.${driver}`;
      switch (assessment.verdict) {
        case "direct":
          return {
            supplierId: assessment.supplierId,
            supplierName: assessment.supplierName,
            verdict: assessment.verdict,
            urgency: "immediate" as const,
            leadTimeWeeks: assessment.leadTimeWeeks,
            subject: `Upcoming requirement you already supply — ${context.requirementLabel}`,
            message: `${common} Your stated capability already covers this. We are contacting you early so capacity can be reserved rather than competed for.`,
          };
        case "adaptable": {
          const changes = assessment.blockingGaps.map((gap) => `• ${gap.label}: ${gap.adaptation}`).join("\n");
          return {
            supplierId: assessment.supplierId,
            supplierName: assessment.supplierName,
            verdict: assessment.verdict,
            urgency: "soon" as const,
            leadTimeWeeks: assessment.leadTimeWeeks,
            subject: `Requirement you could supply with a change — ${context.requirementLabel}`,
            message:
              `${common} Your current specification does not match exactly, but your process envelope suggests you could ` +
              `supply it. What would need to change:\n${changes}\n\nOn our estimate that is about ${assessment.leadTimeWeeks} ` +
              `weeks of work. We would rather start that conversation now than after the shortage.`,
          };
        }
        case "integrable":
          return {
            supplierId: assessment.supplierId,
            supplierName: assessment.supplierName,
            verdict: assessment.verdict,
            urgency: "soon" as const,
            leadTimeWeeks: assessment.leadTimeWeeks,
            subject: `Integration opportunity — ${context.requirementLabel}`,
            message: `${common} You would not make every part of this in-house, but you assemble bought-in components and could integrate it. Worth discussing which parts you would source.`,
          };
        default:
          return {
            supplierId: assessment.supplierId,
            supplierName: assessment.supplierName,
            verdict: assessment.verdict,
            urgency: "enquiry" as const,
            leadTimeWeeks: assessment.leadTimeWeeks,
            subject: `Can you hold this specification? — ${context.requirementLabel}`,
            message: `${common} We could not tell from your published capability whether this is within reach. ${assessment.summary}`,
          };
      }
    });
}
