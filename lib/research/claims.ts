/**
 * Fact-checking what we are about to tell a supplier.
 *
 * An intimation is a message to a real business stating things as fact: that a rule takes effect on
 * a date, that we need a quantity, that the need is "within 23 weeks", that their capability "already
 * covers this". Each is generated from our own records at the moment of drafting, and each can be
 * wrong by the time it is read — not because the drafter erred but because the world moved, or the
 * record under it did. Nothing checked them. This does.
 *
 * ── Two layers, because one is not enough ──────────────────────────────────────────────────────
 *
 *   database   Does the *text* still agree with what we hold? (`checkDraftClaims`, pure.)
 *   register   Is what we hold *true*, according to the issuing body? (`checkPolicyAgainstRegister`.)
 *
 * A draft can match its database row perfectly and still be wrong, if the row was typed in from a
 * rule that was later corrected. Checking only the first layer reports success in exactly that case.
 *
 * ── The mistake that motivated it ──────────────────────────────────────────────────────────────
 *
 * "Within 23 weeks" is computed on the day a draft is written. Approved three weeks later it is
 * false, and the drafter has no way to know. That is the `stale` status: a claim that was true and
 * no longer is, distinguished from a `conflict` because the remedy differs — somebody is wrong, or
 * somebody must re-draft. The structural fix is to quote an absolute date, which a person decides;
 * until then, this finds the stale ones before they are sent.
 *
 * Claims are read back out of the message text rather than carried alongside it, so what is checked
 * is what the recipient would actually read — including anything a person edited.
 */
import { normalizeText, type ClaimCheck, type ClaimStatus } from "@/lib/research/types";
import type { RegisterRecord } from "@/lib/research/registers";

// -----------------------------------------------------------------------------------------------
// Reading claims out of text
// -----------------------------------------------------------------------------------------------

export type ClaimKey =
  | "rule_title"
  | "effective_date"
  | "quantity"
  | "deadline_weeks"
  | "deadline_date"
  | "lead_time_weeks"
  | "capability_direct"
  | "adaptation";

export interface ExtractedClaim {
  key: ClaimKey;
  /** The words as they appear, so a reader can find them. */
  text: string;
  value: string;
}

const DRIVER = /driven by ([\s\S]+?), so it will affect/;
const DRIVER_WITH_DATE = /^([\s\S]*) taking effect on (\d{4}-\d{2}-\d{2})$/;
const QUANTITY = /(\d[\d,]*) units/;
/** Old wording: an interval that is only true on the day it was written. Still read, so old drafts are checked. */
const DEADLINE = /within (\d+) weeks?/;
/** Current wording: an absolute date, which does not age. The trailing full stop separates it from "taking effect on". */
const DEADLINE_DATE = / by (\d{4}-\d{2}-\d{2})\./;
const LEAD_TIME = /about (\d+(?:\.\d+)?) weeks of work/;
const CAPABILITY = /Your stated capability already covers this/;
const ADAPTATION = /^• (.+?): (.+)$/gm;

export function extractClaims(body: string): ExtractedClaim[] {
  const claims: ExtractedClaim[] = [];

  const driver = DRIVER.exec(body);
  if (driver !== null) {
    const dated = DRIVER_WITH_DATE.exec(driver[1]);
    if (dated !== null) {
      claims.push({ key: "rule_title", text: dated[1], value: dated[1] });
      claims.push({ key: "effective_date", text: `taking effect on ${dated[2]}`, value: dated[2] });
    } else {
      claims.push({ key: "rule_title", text: driver[1], value: driver[1] });
    }
  }

  const quantity = QUANTITY.exec(body);
  if (quantity !== null) claims.push({ key: "quantity", text: quantity[0], value: quantity[1].replace(/,/g, "") });

  const deadline = DEADLINE.exec(body);
  if (deadline !== null) claims.push({ key: "deadline_weeks", text: deadline[0], value: deadline[1] });

  const deadlineDate = DEADLINE_DATE.exec(body);
  if (deadlineDate !== null) claims.push({ key: "deadline_date", text: `by ${deadlineDate[1]}`, value: deadlineDate[1] });

  const lead = LEAD_TIME.exec(body);
  if (lead !== null) claims.push({ key: "lead_time_weeks", text: lead[0], value: lead[1] });

  if (CAPABILITY.test(body)) {
    claims.push({ key: "capability_direct", text: "Your stated capability already covers this", value: "direct" });
  }

  for (const match of body.matchAll(ADAPTATION)) {
    claims.push({ key: "adaptation", text: match[0], value: `${match[1]}: ${match[2]}` });
  }
  return claims;
}

// -----------------------------------------------------------------------------------------------
// Layer 1: does the text still agree with what we hold?
// -----------------------------------------------------------------------------------------------

export interface DraftFacts {
  intimationId: string;
  body: string;
  draftedAt: Date;
  /** The assessment this draft was written from. */
  verdict: string;
  leadTimeWeeks: number | null;
  gaps: ReadonlyArray<{ label: string; adaptation?: string }>;
}

export interface RecordFacts {
  asOf: Date;
  requirement: { quantityUnits: number | null; neededBy: string | null };
  policy: { title: string; enforcementDate: string | null } | null;
}

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/** The drafter's own arithmetic, so the check measures the claim and not a rounding difference. */
const weeksUntil = (isoDate: string, from: Date): number =>
  Math.max(Math.round((new Date(`${isoDate}T00:00:00Z`).getTime() - from.getTime()) / WEEK_MS), 0);

/** A week either way: a stored date and a timestamp differ by hours, and rounding does the rest. */
const WEEK_TOLERANCE = 1;

export function checkDraftClaims(draft: DraftFacts, records: RecordFacts): ClaimCheck[] {
  const checks: ClaimCheck[] = [];
  const add = (
    claim: ExtractedClaim,
    status: ClaimStatus,
    found: string | null,
    sourceRef: string | null,
    detail: string | null,
    keyOverride?: string,
  ): void => {
    checks.push({
      subjectType: "intimation",
      subjectId: draft.intimationId,
      claimKey: keyOverride ?? claim.key,
      claimText: claim.text,
      claimedValue: claim.value,
      foundValue: found,
      layer: "database",
      sourceRef,
      status,
      detail,
    });
  };

  for (const claim of extractClaims(draft.body)) {
    switch (claim.key) {
      case "rule_title": {
        if (records.policy === null) {
          add(claim, "unverified", null, "requirements.regulatory_policy_id", "No rule is recorded against this requirement.");
        } else if (normalizeText(records.policy.title) === normalizeText(claim.value)) {
          add(claim, "verified", records.policy.title, "regulatory_policies.title", null);
        } else {
          add(claim, "conflict", records.policy.title, "regulatory_policies.title", "The rule's recorded title differs from the one quoted.");
        }
        break;
      }

      case "effective_date": {
        if (records.policy === null || records.policy.enforcementDate === null) {
          add(claim, "conflict", null, "regulatory_policies.enforcement_date", "The draft quotes a date but no enforcement date is recorded for the rule.");
          break;
        }
        const recorded = records.policy.enforcementDate;
        if (recorded !== claim.value) {
          add(claim, "conflict", recorded, "regulatory_policies.enforcement_date", `The draft says ${claim.value}; the rule's recorded date is ${recorded}.`);
          break;
        }
        add(claim, "verified", recorded, "regulatory_policies.enforcement_date", null);

        // "Taking effect" is future tense. Once the date has passed the date is still right and the
        // sentence is not: the rule is in force, and a supplier reading "will take effect" is misled.
        if (recorded <= records.asOf.toISOString().slice(0, 10)) {
          add(
            claim,
            "stale",
            recorded,
            "regulatory_policies.enforcement_date",
            `The rule took effect on ${recorded}; the draft still describes it as taking effect.`,
            "rule_timing",
          );
        }
        break;
      }

      case "quantity": {
        const recorded = records.requirement.quantityUnits;
        if (recorded === null) {
          add(claim, "unverified", null, "requirements.quantity_units", "No quantity is recorded for the requirement.");
        } else if (String(recorded) === claim.value) {
          add(claim, "verified", String(recorded), "requirements.quantity_units", null);
        } else {
          add(claim, "conflict", String(recorded), "requirements.quantity_units", `The draft says ${claim.value}; the requirement records ${recorded}.`);
        }
        break;
      }

      case "deadline_weeks": {
        const neededBy = records.requirement.neededBy;
        if (neededBy === null) {
          add(claim, "unverified", null, "requirements.needed_by", "No needed-by date is recorded for the requirement.");
          break;
        }
        const claimed = Number(claim.value);
        const now = weeksUntil(neededBy, records.asOf);
        const atDrafting = weeksUntil(neededBy, draft.draftedAt);

        if (Math.abs(claimed - atDrafting) > WEEK_TOLERANCE) {
          // It never matched, even on the day it was written.
          add(claim, "conflict", String(atDrafting), "requirements.needed_by", `On the day it was drafted ${neededBy} was ${atDrafting} weeks away, not ${claimed}.`);
        } else if (Math.abs(claimed - now) > WEEK_TOLERANCE) {
          add(
            claim,
            "stale",
            String(now),
            "requirements.needed_by",
            `True when drafted (${claimed} weeks to ${neededBy}); ${now} week(s) remain now. Quote the date, not the interval.`,
          );
        } else {
          add(claim, "verified", String(now), "requirements.needed_by", null);
        }
        break;
      }

      case "deadline_date": {
        // An absolute date cannot go stale by waiting: it is either the recorded date or it is not.
        const neededBy = records.requirement.neededBy;
        if (neededBy === null) {
          add(claim, "unverified", null, "requirements.needed_by", "No needed-by date is recorded for the requirement.");
        } else if (neededBy === claim.value) {
          add(claim, "verified", neededBy, "requirements.needed_by", null);
        } else {
          add(claim, "conflict", neededBy, "requirements.needed_by", `The draft says by ${claim.value}; the requirement records ${neededBy}.`);
        }
        break;
      }

      case "lead_time_weeks": {
        if (draft.leadTimeWeeks === null) {
          add(claim, "unverified", null, "requirement_matches.lead_time_weeks", "No lead time is recorded for this assessment.");
        } else if (Math.abs(draft.leadTimeWeeks - Number(claim.value)) <= 0.5) {
          add(claim, "verified", String(draft.leadTimeWeeks), "requirement_matches.lead_time_weeks", null);
        } else {
          add(claim, "conflict", String(draft.leadTimeWeeks), "requirement_matches.lead_time_weeks", `The draft says ${claim.value} weeks; the assessment says ${draft.leadTimeWeeks}.`);
        }
        break;
      }

      case "capability_direct": {
        add(
          claim,
          draft.verdict === "direct" ? "verified" : "conflict",
          draft.verdict,
          "requirement_matches.verdict",
          draft.verdict === "direct" ? null : `The draft says the supplier already covers this; the assessment now says "${draft.verdict}".`,
        );
        break;
      }

      case "adaptation": {
        const found = draft.gaps.some((gap) => claim.value === `${gap.label}: ${gap.adaptation ?? ""}`);
        add(
          claim,
          found ? "verified" : "conflict",
          found ? claim.value : null,
          "requirement_matches.gaps",
          found ? null : "This change is not in the supplier's current assessment.",
        );
        break;
      }
    }
  }
  return checks;
}

// -----------------------------------------------------------------------------------------------
// Layer 2: is what we hold true, according to the issuing body?
// -----------------------------------------------------------------------------------------------

export interface PolicyFacts {
  policyId: string;
  title: string;
  enforcementDate: string | null;
  publishedOn: string | null;
  sourceCode: string | null;
  documentNumber: string | null;
  sourceUrl: string | null;
}

/**
 * Compare a stored rule with what its register says today. `record` is `null` when the register
 * could not be reached, and `unavailable` then carries why — so a failed lookup produces a
 * could_not_check, and is never mistaken for a rule that was not found.
 */
export function checkPolicyAgainstRegister(
  policy: PolicyFacts,
  outcome: { record: RegisterRecord } | { unavailable: string },
): ClaimCheck[] {
  const base = { subjectType: "policy" as const, subjectId: policy.policyId, layer: "register" as const };
  const make = (
    claimKey: string,
    claimText: string,
    claimedValue: string | null,
    foundValue: string | null,
    status: ClaimStatus,
    detail: string | null,
    sourceRef: string | null,
  ): ClaimCheck => ({ ...base, claimKey, claimText, claimedValue, foundValue, status, detail, sourceRef });

  if (policy.sourceCode === null || policy.documentNumber === null) {
    return [
      make(
        "provenance",
        `${policy.title} — enforcement ${policy.enforcementDate ?? "date not recorded"}`,
        policy.enforcementDate,
        null,
        "unverified",
        "Entered by hand: no issuing document is recorded, so there is nothing to check it against.",
        null,
      ),
    ];
  }

  if ("unavailable" in outcome) {
    return [
      make("register_lookup", `${policy.documentNumber} at ${policy.sourceCode}`, policy.documentNumber, null, "could_not_check", outcome.unavailable, policy.sourceUrl),
    ];
  }

  const { record } = outcome;
  if (!record.found) {
    return [
      make(
        "register_lookup",
        `${policy.documentNumber} at ${policy.sourceCode}`,
        policy.documentNumber,
        null,
        "conflict",
        "The register has no document with this number. It was withdrawn, renumbered, or recorded wrongly.",
        policy.sourceUrl,
      ),
    ];
  }

  const checks: ClaimCheck[] = [];

  checks.push(
    normalizeText(record.title ?? "") === normalizeText(policy.title)
      ? make("policy_title", policy.title, policy.title, record.title, "verified", null, record.url)
      : make("policy_title", policy.title, policy.title, record.title, "conflict", "The register's title differs from the one stored.", record.url),
  );

  if (policy.publishedOn !== null) {
    checks.push(
      record.publishedOn === policy.publishedOn
        ? make("published_on", `published ${policy.publishedOn}`, policy.publishedOn, record.publishedOn, "verified", null, record.url)
        : make("published_on", `published ${policy.publishedOn}`, policy.publishedOn, record.publishedOn, "conflict", "The register gives a different publication date.", record.url),
    );
  }

  if (policy.enforcementDate !== null) {
    const dates = record.effectiveDates;
    const claimText = `in force ${policy.enforcementDate}`;
    if (dates.length === 0) {
      checks.push(
        make(
          "effective_date",
          claimText,
          policy.enforcementDate,
          null,
          "unverified",
          "The register states no effective date; this one was supplied by a reviewer from the text.",
          record.url,
        ),
      );
    } else if (dates.includes(policy.enforcementDate)) {
      checks.push(
        make(
          "effective_date",
          claimText,
          policy.enforcementDate,
          dates.join(", "),
          "verified",
          dates.length > 1 ? `The act applies in stages (${dates.join(", ")}); this is one of them.` : null,
          record.url,
        ),
      );
    } else {
      checks.push(
        make(
          "effective_date",
          claimText,
          policy.enforcementDate,
          dates.join(", "),
          "conflict",
          `The register gives ${dates.join(", ")}; the stored date is ${policy.enforcementDate}.`,
          record.url,
        ),
      );
    }
  }

  if (record.corrections !== null && record.corrections > 0) {
    checks.push(
      make(
        "register_corrections",
        `${record.corrections} correction(s) listed by the register`,
        null,
        String(record.corrections),
        "conflict",
        "The register lists corrections against this document after publication, so the stored text may be superseded.",
        record.url,
      ),
    );
  }

  return checks;
}
