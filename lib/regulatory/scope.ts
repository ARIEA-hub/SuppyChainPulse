/**
 * Triage: is this rule even the kind of thing this platform is about?
 *
 * A month of the Federal Register is a few hundred final rules, and almost all of them are
 * fisheries quotas, airspace designations, drug approvals and banking notices. Putting all of them
 * in a review queue makes the queue useless, and a reviewer skimming past four hundred irrelevant
 * documents will miss the one that matters.
 *
 * **This triages by CFR citation, not by prose.** Matching regulatory English against a trade
 * vocabulary does not work: on the first real poll of 31 rules, the text matcher fired once, and
 * the hit was "Mason District Hospital Heliport" matching `masonry`. A CFR title and part, by
 * contrast, is a structured, stable statement of which body of law a rule amends, and that is
 * genuinely informative about whether construction and manufacturing are involved.
 *
 * Three outcomes, and the middle one is load-bearing:
 *   - `in_scope`     — amends a body of law this platform's trades live under;
 *   - `out_of_scope` — amends one they demonstrably do not;
 *   - `unknown`      — no citation, or a title not listed here.
 *
 * `unknown` is the default and is **never** treated as "ignore". A rule with no CFR reference is
 * exactly the kind this map cannot speak about, and silently dropping it would reintroduce the
 * failure this codebase has already fixed twice: discarding records while reporting success.
 */

export type RegulatoryScope = "in_scope" | "out_of_scope" | "unknown";

export interface ScopeVerdict {
  scope: RegulatoryScope;
  /** Why, in a reviewer's words. Shown in the queue so the verdict can be disagreed with. */
  reason: string;
}

interface TitleRule {
  title: number;
  label: string;
  scope: Exclude<RegulatoryScope, "unknown">;
  /** When present, the verdict applies only to these parts; other parts of the title are unknown. */
  parts?: ReadonlyArray<[number, number]>;
}

/**
 * CFR titles this platform's work lives under, or demonstrably does not.
 *
 * Deliberately partial. A title absent from this list yields `unknown`, which keeps the document in
 * the queue — the cost of a false `unknown` is a reviewer's glance, and the cost of a false
 * `out_of_scope` is a missed rule that suppliers needed to hear about.
 */
const TITLE_RULES: readonly TitleRule[] = [
  // --- construction, manufacturing and the environment they work in ---------------------------
  // Part ranges matter more than titles. The first poll classified four Coast Guard safety zones as
  // in scope purely because 33 CFR is "Navigable Waters" — a title-level map reshuffles noise
  // rather than removing it, so every title whose relevance is confined to part of it says which.
  { title: 29, label: "Labor — OSHA construction and general industry standards", scope: "in_scope", parts: [[1900, 1999]] },
  { title: 40, label: "Protection of Environment — EPA emissions, water and waste", scope: "in_scope" },
  { title: 24, label: "Housing and Urban Development", scope: "in_scope" },
  // 2 CFR 184 is Build America, Buy America; 200 carries the domestic-preference conditions.
  { title: 2, label: "Grants and Agreements — Build America, Buy America and its conditions", scope: "in_scope", parts: [[180, 200]] },
  { title: 48, label: "Federal Acquisition Regulation — procurement and domestic content", scope: "in_scope" },
  { title: 41, label: "Public Contracts and Property Management", scope: "in_scope" },
  // 320–332 is the Corps regulatory programme (Section 404 dredge-and-fill permits). 165 is Coast
  // Guard regulated navigation areas — safety and security zones, which build nothing.
  { title: 33, label: "Navigable Waters — Army Corps permits and site works", scope: "in_scope", parts: [[320, 332]] },
  // 190–199 is PHMSA pipeline safety. The rest of title 49 is vehicle, rail and carrier rules.
  { title: 49, label: "Transportation — PHMSA pipeline safety", scope: "in_scope", parts: [[190, 199]] },
  // DOE energy conservation standards for appliances and commercial equipment: squarely HVAC.
  { title: 10, label: "Energy — appliance and equipment efficiency standards", scope: "in_scope", parts: [[429, 431]] },

  // --- demonstrably not this platform ----------------------------------------------------------
  { title: 14, label: "Aeronautics and Space — airspace, airworthiness", scope: "out_of_scope" },
  { title: 50, label: "Wildlife and Fisheries", scope: "out_of_scope" },
  { title: 47, label: "Telecommunication", scope: "out_of_scope" },
  { title: 21, label: "Food and Drugs", scope: "out_of_scope" },
  { title: 7, label: "Agriculture", scope: "out_of_scope" },
  { title: 12, label: "Banks and Banking", scope: "out_of_scope" },
  { title: 17, label: "Commodity and Securities Exchanges", scope: "out_of_scope" },
  { title: 20, label: "Employees' Benefits", scope: "out_of_scope" },
  { title: 42, label: "Public Health", scope: "out_of_scope" },
  { title: 26, label: "Internal Revenue", scope: "out_of_scope" },
  { title: 8, label: "Aliens and Nationality", scope: "out_of_scope" },
  { title: 22, label: "Foreign Relations", scope: "out_of_scope" },
  { title: 45, label: "Public Welfare", scope: "out_of_scope" },
];

const toNumber = (value: string | null): number | null => {
  if (value === null) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) ? parsed : null;
};

function verdictFor(titleNumber: number, partNumber: number | null): TitleRule | null {
  for (const rule of TITLE_RULES) {
    if (rule.title !== titleNumber) continue;
    if (rule.parts === undefined) return rule;
    if (partNumber === null) continue;
    if (rule.parts.some(([from, to]) => partNumber >= from && partNumber <= to)) return rule;
  }
  return null;
}

/**
 * Judge a document by its citations.
 *
 * A rule citing several titles is `in_scope` if **any** of them is: a rule that touches both EPA
 * limits and fisheries quotas still touches EPA limits. Only when every citation is positively
 * out of scope is the document itself called out of scope.
 */
export function classifyScope(
  citations: ReadonlyArray<{ title: string | null; part: string | null }>,
): ScopeVerdict {
  if (citations.length === 0) {
    return { scope: "unknown", reason: "No CFR reference given, so the citation says nothing either way." };
  }

  const matched = citations
    .map((citation) => {
      const titleNumber = toNumber(citation.title);
      if (titleNumber === null) return null;
      const rule = verdictFor(titleNumber, toNumber(citation.part));
      return rule === null ? null : { rule, citation };
    })
    .filter((entry): entry is { rule: TitleRule; citation: { title: string | null; part: string | null } } => entry !== null);

  const inScope = matched.find((entry) => entry.rule.scope === "in_scope");
  if (inScope !== undefined) {
    return {
      scope: "in_scope",
      reason: `Amends ${inScope.citation.title} CFR ${inScope.citation.part ?? ""}`.trim() + ` — ${inScope.rule.label}.`,
    };
  }

  const unlisted = citations.length - matched.length;
  if (matched.length > 0 && unlisted === 0) {
    const labels = [...new Set(matched.map((entry) => entry.rule.label))];
    return { scope: "out_of_scope", reason: `Only amends ${labels.join("; ")}.` };
  }

  const cited = citations
    .map((citation) => `${citation.title ?? "?"} CFR ${citation.part ?? ""}`.trim())
    .join(", ");
  return { scope: "unknown", reason: `Cites ${cited}, which this triage map does not cover.` };
}

/**
 * US states this deployment has a boundary for, by the name a Federal Register title uses.
 *
 * Only states with loaded geometry appear. A state named here but without a boundary would be
 * worse than one missing: `upsertPolicy` would refuse the promotion at the last step, after the
 * document had already been judged promotable.
 */
const STATE_JURISDICTIONS: Readonly<Record<string, string>> = {
  nevada: "US-NV",
  ohio: "US-OH",
  virginia: "US-VA",
  wyoming: "US-WY",
};

/**
 * The state a rule binds, when its title says so.
 *
 * The Federal Register carries state programme approvals as federal instruments — "Virginia:
 * Approval of State Coal Combustion Residuals Permit Program", "Wyoming Regulatory Program" — and
 * they bind one state while being published federally. Scoped to `US-FEDERAL` they would reach
 * every contractor in the country about a rule that does not touch them, which is what happened to
 * the Nevada underground-storage-tank approval before this existed.
 *
 * This reads a title, so it is a hint and not a finding: it is used to *withhold* a document from
 * automation and to suggest a scope to a reviewer, never to set one unattended. "West Virginia"
 * must not match "Virginia", hence the word boundary at the start.
 */
export function detectStateScope(title: string): { state: string; jurisdictionCode: string } | null {
  const leading = /^([A-Z][a-z]+)\b\s*[:,]|^([A-Z][a-z]+)\s+Regulatory Program\b/.exec(title.trim());
  const candidate = (leading?.[1] ?? leading?.[2] ?? "").toLowerCase();
  const jurisdictionCode = STATE_JURISDICTIONS[candidate];
  return jurisdictionCode === undefined ? null : { state: candidate, jurisdictionCode };
}
