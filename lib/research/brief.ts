/**
 * A one-page research brief for a requirement: what we are claiming, what stands behind each claim,
 * and what a person must do before anything is sent.
 *
 * Deterministic on purpose. Every sentence is assembled from records and check results; nothing is
 * generated, so nothing can be invented. A brief that read well but contained one fabricated line
 * would be worse than no brief, because it would be trusted.
 *
 * It is honest about thin evidence: with one issuing document and one supplier's self-declaration it
 * says that, rather than padding to look thorough.
 */
import type { Pool } from "pg";
import { assessSource, loadSourceFacts, type SourceAssessment } from "@/lib/research/credibility";
import {
  databaseChecks,
  latestChecks,
  loadRequirementEvidence,
  type RequirementEvidence,
  type StoredCheck,
} from "@/lib/research/verify";
import { STATUS_SEVERITY, worstStatus, type ClaimCheck, type ClaimStatus } from "@/lib/research/types";

/** External checks older than this are shown, but flagged as needing a re-run. */
export const REGISTER_CHECK_MAX_AGE_DAYS = 7;

export interface ClaimGroup {
  claimKey: string;
  /** Worst status across every pending draft that makes this claim. */
  status: ClaimStatus;
  layer: "database" | "register";
  text: string;
  found: string | null;
  detail: string | null;
  drafts: number;
  checkedAt: string | null;
}

export interface Brief {
  requirementId: string;
  label: string;
  generatedAt: string;
  rule: { code: string; title: string; enforcementDate: string | null; source: string | null } | null;
  pendingDrafts: number;
  suppliersAssessed: number;
  claims: ClaimGroup[];
  registerCheckedAt: string | null;
  registerCheckStale: boolean;
  source: SourceAssessment | null;
  unverified: string[];
  actions: string[];
  headline: string;
}

const dayDiff = (iso: string, now: Date): number => (now.getTime() - new Date(iso).getTime()) / 86_400_000;

function group(checks: ReadonlyArray<ClaimCheck & { checkedAt?: string }>): ClaimGroup[] {
  const byKey = new Map<string, Array<ClaimCheck & { checkedAt?: string }>>();
  for (const check of checks) {
    const key = `${check.layer}:${check.claimKey}`;
    byKey.set(key, [...(byKey.get(key) ?? []), check]);
  }
  return [...byKey.values()]
    .map((members) => {
      const status = worstStatus(members.map((member) => member.status));
      const worst = members.find((member) => member.status === status) ?? members[0];
      return {
        claimKey: worst.claimKey,
        status,
        layer: worst.layer,
        text: worst.claimText,
        found: worst.foundValue,
        detail: worst.detail,
        drafts: new Set(members.map((member) => member.subjectId)).size,
        checkedAt: worst.checkedAt ?? null,
      };
    })
    .sort((a, b) => STATUS_SEVERITY[b.status] - STATUS_SEVERITY[a.status] || a.claimKey.localeCompare(b.claimKey));
}

export function buildBrief(
  evidence: RequirementEvidence,
  registerChecks: readonly StoredCheck[],
  source: SourceAssessment | null,
  now: Date,
): Brief {
  const live = databaseChecks(evidence, now);
  const claims = group([...live, ...registerChecks]);

  const registerCheckedAt = registerChecks.map((check) => check.checkedAt).sort().at(-1) ?? null;
  const registerCheckStale = registerCheckedAt !== null && dayDiff(registerCheckedAt, now) > REGISTER_CHECK_MAX_AGE_DAYS;

  const unverified = claims.filter((c) => c.status === "unverified").map((c) => `${c.text}${c.detail ? ` — ${c.detail}` : ""}`);

  const actions: string[] = [];
  if (claims.some((c) => c.status === "conflict")) actions.push("Do not approve: at least one claim contradicts the record or the register. Resolve each conflict first.");
  if (claims.some((c) => c.status === "stale")) actions.push("Re-draft the stale intimation(s) so wording matches today, then approve.");
  if (claims.some((c) => c.status === "could_not_check")) actions.push("A check could not be made. Re-run verification before relying on the register layer.");
  if (evidence.policy !== null && registerCheckedAt === null) actions.push("The register has not been consulted yet. Run verification.");
  if (registerCheckStale) actions.push(`The register check is over ${REGISTER_CHECK_MAX_AGE_DAYS} days old. Run verification again.`);
  if (claims.some((c) => c.status === "unverified")) actions.push("Some claims rest on hand-entered or unstated data: have a person confirm them against the issuing document.");
  if (evidence.drafts.length === 0) actions.push("No pending intimations: nothing to check yet.");
  if (actions.length === 0) actions.push("No blocking issues found. A person still approves.");

  const counts = (status: ClaimStatus) => claims.filter((c) => c.status === status).length;
  const headline =
    evidence.drafts.length === 0
      ? "No pending intimations to check."
      : `${claims.length} claim(s): ${counts("verified")} verified, ${counts("conflict")} conflict, ${counts("stale")} stale, ${counts("unverified")} unverified, ${counts("could_not_check")} could not be checked.`;

  return {
    requirementId: evidence.requirement.id,
    label: evidence.requirement.label,
    generatedAt: now.toISOString(),
    rule:
      evidence.policy === null
        ? null
        : {
            code: evidence.policy.policyCode,
            title: evidence.policy.title,
            enforcementDate: evidence.policy.enforcementDate,
            source: evidence.policy.sourceCode,
          },
    pendingDrafts: evidence.drafts.length,
    suppliersAssessed: evidence.suppliersAssessed,
    claims,
    registerCheckedAt,
    registerCheckStale,
    source,
    unverified,
    actions,
    headline,
  };
}

export async function loadBrief(pool: Pool, requirementId: string, now: Date = new Date()): Promise<Brief | null> {
  const evidence = await loadRequirementEvidence(pool, requirementId);
  if (evidence === null) return null;
  const register = evidence.policy === null ? [] : await latestChecks(pool, "policy", evidence.policy.policyId, "register");
  let source: SourceAssessment | null = null;
  if (evidence.policy?.sourceCode) {
    const facts = (await loadSourceFacts(pool)).find((entry) => entry.code === evidence.policy?.sourceCode);
    source = facts ? assessSource(facts) : null;
  }
  return buildBrief(evidence, register, source, now);
}

const MARK: Record<ClaimStatus, string> = {
  verified: "OK",
  conflict: "CONFLICT",
  stale: "STALE",
  unverified: "UNVERIFIED",
  could_not_check: "COULD NOT CHECK",
};

export function renderBriefMarkdown(brief: Brief): string {
  const lines: string[] = [`# Brief: ${brief.label}`, "", brief.headline, ""];
  if (brief.rule) {
    lines.push(`**Rule:** ${brief.rule.title} (${brief.rule.code}${brief.rule.enforcementDate ? `, in force ${brief.rule.enforcementDate}` : ""})`);
  } else {
    lines.push("**Rule:** none recorded against this requirement.");
  }
  lines.push(`**Pending intimations:** ${brief.pendingDrafts} · **Suppliers assessed:** ${brief.suppliersAssessed}`);
  lines.push(
    brief.registerCheckedAt
      ? `**Register last consulted:** ${brief.registerCheckedAt}${brief.registerCheckStale ? " (out of date)" : ""}`
      : "**Register last consulted:** never",
  );
  lines.push("", "## Claims", "");
  for (const claim of brief.claims) {
    lines.push(`- [${MARK[claim.status]}] (${claim.layer}) ${claim.text}${claim.drafts > 1 ? ` — in ${claim.drafts} drafts` : ""}${claim.detail ? ` — ${claim.detail}` : ""}`);
  }
  if (brief.claims.length === 0) lines.push("- none");
  if (brief.source) lines.push("", "## Issuing source", "", brief.source.summary);
  lines.push("", "## Before sending", "", ...brief.actions.map((action) => `- ${action}`));
  lines.push("", "_Credible is not correct: a source rating says how much weight an unchecked claim deserves, never that a claim is true._");
  return lines.join("\n");
}
