/**
 * Does this product actually meet the requirement?
 *
 * The framework is a specification on each side — what is needed, what is offered — and a comparison
 * per attribute in a common unit. Three rules shape it, and all three exist because the alternative
 * silently approves the wrong part:
 *
 *   1. **Missing is not passing.** If a requirement names an attribute the product does not state,
 *      the verdict is `unknown`, never `compatible`. An unstated pressure rating is not a high one.
 *      This is the same fail-closed rule the consent and screening gates use.
 *   2. **Units are converted, never assumed.** A 30 m³/h duty and a 500 L/min pump are the same
 *      number; an engine that compares the digits rejects a perfect match. An unrecognised unit is
 *      an error, not a shrug.
 *   3. **Blocking and advisory are different.** A material mismatch stops the order; a colour
 *      mismatch is worth mentioning. Collapsing both into a score hides the one that matters, so
 *      findings carry severity and the verdict is driven only by blocking ones.
 *
 * The score exists for ranking alternatives, not for deciding. A part can score 0.9 and be
 * unusable — which is why `verdict` is computed from blocking findings rather than from the score.
 */
import { convert, isKnownUnit, unitDimension, UnknownUnitError } from "@/lib/products/units";

export type Comparator =
  /** Values must match exactly, after unit conversion or case folding. */
  | "equals"
  /** Product value must be at least the requirement — load ratings, capacity. */
  | "at_least"
  /** Product value must not exceed the requirement — weight, footprint, power draw. */
  | "at_most"
  /** Product value must fall inside the inclusive range. */
  | "within"
  /** Product value must be one of the accepted options — grades, finishes. */
  | "one_of"
  /** Product must offer every listed item — certifications, approvals. */
  | "includes_all";

export type SpecValue =
  | { type: "number"; value: number; unit?: string }
  | { type: "range"; min: number; max: number; unit?: string }
  | { type: "text"; value: string }
  | { type: "list"; values: string[] }
  | { type: "boolean"; value: boolean };

export interface RequirementAttribute {
  key: string;
  label: string;
  comparator: Comparator;
  expected: SpecValue;
  /** Blocking failures make the product unusable; advisory ones are reported and ranked. */
  severity: "blocking" | "advisory";
  /** Fractional slack on numeric comparisons: 0.05 allows 5% either way. */
  tolerance?: number;
}

export interface ProductSpecification {
  productId: string;
  name: string;
  /** Attribute key to stated value. Anything absent is unknown, not zero and not false. */
  attributes: Record<string, SpecValue>;
}

export interface Requirement {
  requirementId: string;
  label: string;
  attributes: RequirementAttribute[];
}

export type AttributeVerdict = "pass" | "fail" | "unknown";

export interface AttributeFinding {
  key: string;
  label: string;
  verdict: AttributeVerdict;
  severity: "blocking" | "advisory";
  /** A sentence an engineer or a buyer can act on. */
  explanation: string;
  expected: string;
  actual: string;
}

export interface CompatibilityReport {
  productId: string;
  requirementId: string;
  /** compatible: every blocking attribute passes. incompatible: one failed. indeterminate: gaps. */
  verdict: "compatible" | "incompatible" | "indeterminate";
  /** Share of attributes that passed, weighted by severity. For ranking only. */
  score: number;
  findings: AttributeFinding[];
  blockingFailures: AttributeFinding[];
  unknowns: AttributeFinding[];
}

function describe(value: SpecValue): string {
  switch (value.type) {
    case "number":
      return `${value.value}${value.unit === undefined ? "" : ` ${value.unit}`}`;
    case "range":
      return `${value.min} to ${value.max}${value.unit === undefined ? "" : ` ${value.unit}`}`;
    case "text":
      return value.value;
    case "list":
      return value.values.join(", ");
    case "boolean":
      return value.value ? "yes" : "no";
  }
}

/** Bring a product value into the requirement's unit so the numbers are comparable. */
function numericIn(value: SpecValue, targetUnit: string | undefined): number | null {
  if (value.type !== "number") return null;
  if (targetUnit === undefined || value.unit === undefined) return value.value;
  if (!isKnownUnit(value.unit)) throw new UnknownUnitError(value.unit);
  if (!isKnownUnit(targetUnit)) throw new UnknownUnitError(targetUnit);
  if (unitDimension(value.unit) !== unitDimension(targetUnit)) return null;
  return convert(value.value, value.unit, targetUnit);
}

function normaliseText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Slack for boundary comparisons, because unit conversion does not land on exact decimals.
 *
 * 500 L/min is exactly 30 m3/h by definition, but in binary floating point the conversion yields
 * 29.999999999999996, so a bare `>= 30` rejects a pump that precisely meets the duty. The same
 * reasoning gives the matcher its SIMILARITY_TOLERANCE against pgvector's float4 storage: compare
 * physical quantities with a tolerance, or the arithmetic decides engineering questions.
 */
function boundarySlack(magnitude: number): number {
  return Math.max(Math.abs(magnitude), 1) * 1e-9;
}

function compareAttribute(attribute: RequirementAttribute, actual: SpecValue | undefined): AttributeFinding {
  const base = {
    key: attribute.key,
    label: attribute.label,
    severity: attribute.severity,
    expected: describe(attribute.expected),
  };

  // Rule 1: silence is not agreement.
  if (actual === undefined) {
    return {
      ...base,
      verdict: "unknown",
      actual: "not stated",
      explanation: `The product does not state ${attribute.label.toLowerCase()}. Ask the supplier — an unstated value is not a passing one.`,
    };
  }

  const actualText = describe(actual);
  const finding = (verdict: AttributeVerdict, explanation: string): AttributeFinding => ({
    ...base,
    verdict,
    actual: actualText,
    explanation,
  });

  try {
    switch (attribute.comparator) {
      case "at_least":
      case "at_most": {
        const expected = attribute.expected;
        if (expected.type !== "number") return finding("unknown", "The requirement is not a number, so it cannot be compared numerically.");
        const converted = numericIn(actual, expected.unit);
        if (converted === null) {
          return finding("unknown", `'${actualText}' cannot be compared with '${base.expected}' — different kinds of quantity.`);
        }
        const slack = (attribute.tolerance ?? 0) * Math.abs(expected.value) + boundarySlack(expected.value);
        const passes =
          attribute.comparator === "at_least"
            ? converted >= expected.value - slack
            : converted <= expected.value + slack;
        const direction = attribute.comparator === "at_least" ? "at least" : "no more than";
        return finding(
          passes ? "pass" : "fail",
          passes
            ? `${actualText} meets the requirement of ${direction} ${base.expected}.`
            : `${actualText} does not meet the requirement of ${direction} ${base.expected}.`,
        );
      }

      case "within": {
        const expected = attribute.expected;
        if (expected.type !== "range") return finding("unknown", "The requirement is not a range.");
        const converted = numericIn(actual, expected.unit);
        if (converted === null) return finding("unknown", `'${actualText}' cannot be compared with the range ${base.expected}.`);
        const slack =
          (attribute.tolerance ?? 0) * Math.abs(expected.max - expected.min) + boundarySlack(expected.max);
        const passes = converted >= expected.min - slack && converted <= expected.max + slack;
        return finding(
          passes ? "pass" : "fail",
          passes ? `${actualText} is inside ${base.expected}.` : `${actualText} is outside ${base.expected}.`,
        );
      }

      case "equals": {
        const expected = attribute.expected;
        if (expected.type === "number") {
          const converted = numericIn(actual, expected.unit);
          if (converted === null) return finding("unknown", `'${actualText}' cannot be compared with '${base.expected}'.`);
          const slack = (attribute.tolerance ?? 0) * Math.abs(expected.value) + boundarySlack(expected.value);
          const passes = Math.abs(converted - expected.value) <= slack;
          return finding(
            passes ? "pass" : "fail",
            passes ? `${actualText} matches ${base.expected}.` : `${actualText} differs from the required ${base.expected}.`,
          );
        }
        if (expected.type === "boolean" && actual.type === "boolean") {
          const passes = expected.value === actual.value;
          return finding(passes ? "pass" : "fail", passes ? `Matches: ${actualText}.` : `Required ${base.expected}, product is ${actualText}.`);
        }
        if (expected.type === "text" && actual.type === "text") {
          const passes = normaliseText(expected.value) === normaliseText(actual.value);
          return finding(passes ? "pass" : "fail", passes ? `Matches ${base.expected}.` : `Required ${base.expected}, product is ${actualText}.`);
        }
        return finding("unknown", `'${actualText}' and '${base.expected}' are not the same kind of value.`);
      }

      case "one_of": {
        const expected = attribute.expected;
        if (expected.type !== "list") return finding("unknown", "The requirement is not a list of options.");
        if (actual.type !== "text") return finding("unknown", `'${actualText}' is not a single value to look up.`);
        const accepted = expected.values.map(normaliseText);
        const passes = accepted.includes(normaliseText(actual.value));
        return finding(
          passes ? "pass" : "fail",
          passes ? `${actualText} is an accepted option.` : `${actualText} is not among the accepted options (${base.expected}).`,
        );
      }

      case "includes_all": {
        const expected = attribute.expected;
        if (expected.type !== "list") return finding("unknown", "The requirement is not a list.");
        if (actual.type !== "list") return finding("unknown", `'${actualText}' is not a list.`);
        const offered = new Set(actual.values.map(normaliseText));
        const missing = expected.values.filter((item) => !offered.has(normaliseText(item)));
        return finding(
          missing.length === 0 ? "pass" : "fail",
          missing.length === 0
            ? `All required items are present: ${base.expected}.`
            : `Missing: ${missing.join(", ")}.`,
        );
      }
    }
  } catch (error) {
    if (error instanceof UnknownUnitError) {
      // An unrecognised unit is a gap in the data, not a failing product.
      return finding("unknown", error.message);
    }
    throw error;
  }
}

/**
 * Evaluate one product against one requirement.
 *
 * `verdict` is decided by blocking attributes alone. A product with unknown blocking attributes is
 * `indeterminate` — explicitly not the same as compatible, and the state that should send a buyer
 * back to the supplier rather than to a purchase order.
 */
export function evaluateCompatibility(requirement: Requirement, product: ProductSpecification): CompatibilityReport {
  const findings = requirement.attributes.map((attribute) =>
    compareAttribute(attribute, product.attributes[attribute.key]),
  );

  const blockingFailures = findings.filter((finding) => finding.severity === "blocking" && finding.verdict === "fail");
  const blockingUnknowns = findings.filter((finding) => finding.severity === "blocking" && finding.verdict === "unknown");
  const unknowns = findings.filter((finding) => finding.verdict === "unknown");

  // Blocking attributes weigh three times an advisory one when ranking.
  const weightOf = (finding: AttributeFinding) => (finding.severity === "blocking" ? 3 : 1);
  const totalWeight = findings.reduce((sum, finding) => sum + weightOf(finding), 0);
  const earned = findings.reduce(
    (sum, finding) => sum + (finding.verdict === "pass" ? weightOf(finding) : 0),
    0,
  );

  const verdict =
    blockingFailures.length > 0 ? "incompatible" : blockingUnknowns.length > 0 ? "indeterminate" : "compatible";

  return {
    productId: product.productId,
    requirementId: requirement.requirementId,
    verdict,
    score: totalWeight === 0 ? 1 : earned / totalWeight,
    findings,
    blockingFailures,
    unknowns,
  };
}

export interface RankedAlternative extends CompatibilityReport {
  name: string;
}

/**
 * Rank candidate products for a requirement.
 *
 * Compatible first, then indeterminate, then incompatible — and only within each group by score, so
 * a well-specified near-miss never outranks a part that actually fits.
 */
export function rankAlternatives(
  requirement: Requirement,
  products: readonly ProductSpecification[],
): RankedAlternative[] {
  const order = { compatible: 0, indeterminate: 1, incompatible: 2 };
  return products
    .map((product) => ({ ...evaluateCompatibility(requirement, product), name: product.name }))
    .sort((a, b) => order[a.verdict] - order[b.verdict] || b.score - a.score);
}
