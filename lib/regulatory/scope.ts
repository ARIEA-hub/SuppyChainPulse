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
 * Which US states, districts and territories a title names.
 *
 * This answers one question only — *does the title name a place?* — and needs no geometry. Whether a
 * reviewer can then scope the rule to it is a separate question that needs a boundary, and keeping
 * the two apart is the point. The first version of this guard held only the four states that had
 * boundaries loaded, so a title naming Montana answered "no" because the *second* answer was "no",
 * and a rule binding Montana could auto-promote at `US-FEDERAL` and reach every contractor in the
 * country. The name list is now complete; `lib/geo/us-states.ts` also generates a boundary target
 * for every row, and a test asserts none is missing.
 *
 * **A match always withholds.** The Federal Register publishes state programme approvals as federal
 * instruments — "Virginia: Approval of State Coal Combustion Residuals Permit Program", "Wyoming
 * Regulatory Program" — so a state in the title is strong evidence the rule binds that state. Reading
 * a title is a hint, never a finding, and it is therefore only ever used to *keep a document away
 * from automation* and to suggest a scope to a person. A false match costs a reviewer a glance; a
 * missed one costs a rule reaching the wrong country.
 *
 * Matching rules, each earned by a case that goes wrong without it:
 *   - **Anywhere in the title**, not only at the start: "Air Plan Approval; Montana; Regional Haze".
 *   - **Longest name first, consuming what it matches.** That is what stops "West Virginia" also
 *     matching "Virginia", and "New Mexico" or "Washington, DC" matching a shorter name inside them.
 *   - **Case-insensitive for names**, because titles arrive in both Title Case and ALL CAPS.
 *   - **A letter on either side is not a boundary**, so "Washingtonian" and "Marylandia" are not
 *     matches, while "Virginia's" is.
 *   - **Postal codes only in the `, TX` form** — comma before, terminator after, upper case — since
 *     two-letter codes are otherwise ordinary words ("or", "in", "me", "hi", "ok", "as").
 *   - **Several states are all returned**, in order of appearance, because a rule naming two states
 *     binds neither alone.
 */
import { jurisdictionCodeFor, US_STATES, type UsState } from "@/lib/geo/us-states";

export interface NamedState {
  /** Canonical name, e.g. `West Virginia`. */
  name: string;
  usps: string;
  fips: string;
  /** The jurisdiction a reviewer would scope the rule to: `US-WV`. */
  jurisdictionCode: string;
  /** The text in the title that matched, as written. */
  matched: string;
}

interface NamePattern {
  state: UsState;
  text: string;
  pattern: RegExp;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every name and alias with its own matcher, longest first so a longer name consumes its text
 * before a shorter one inside it gets a chance. Built once; the table does not change at runtime.
 */
const NAME_PATTERNS: readonly NamePattern[] = US_STATES.flatMap((state) =>
  [state.name, ...(state.aliases ?? [])].map((text) => ({
    state,
    text,
    // A letter either side is not a boundary; punctuation and the apostrophe in "Virginia's" are.
    pattern: new RegExp(`(?<![A-Za-z])${escapeRegExp(text)}(?![A-Za-z])`, "gi"),
  })),
).sort((a, b) => b.text.length - a.text.length);

const USPS_BY_CODE = new Map(US_STATES.map((state) => [state.usps, state] as const));

/** `, TX` followed by a terminator. Case-sensitive on purpose: see the module comment. */
const POSTAL_FORM = /,\s*([A-Z]{2})(?=\s*(?:[;,)]|$))/g;

/**
 * Every state, district or territory the title names, in order of first appearance.
 *
 * An empty array means the title names none — which says nothing about whether the rule is national,
 * only that this guard has no objection.
 */
export function findNamedStates(title: string): NamedState[] {
  // Matched spans are blanked out of this working copy as they are consumed.
  let work = title;
  const hits: Array<{ index: number; state: UsState; matched: string }> = [];

  const blank = (index: number, length: number): void => {
    work = work.slice(0, index) + " ".repeat(length) + work.slice(index + length);
  };

  for (const { state, pattern } of NAME_PATTERNS) {
    pattern.lastIndex = 0;
    // Collect first, then blank: blanking while iterating would shift indices under the matcher.
    const found: Array<{ index: number; text: string }> = [];
    for (const match of work.matchAll(pattern)) found.push({ index: match.index ?? 0, text: match[0] });
    for (const { index, text } of found) {
      hits.push({ index, state, matched: text });
      blank(index, text.length);
    }
  }

  for (const match of work.matchAll(POSTAL_FORM)) {
    const state = USPS_BY_CODE.get(match[1]);
    if (state === undefined) continue;
    // Point at the letters, not the comma, so ordering follows where the place is named.
    const index = (match.index ?? 0) + match[0].length - match[1].length;
    hits.push({ index, state, matched: match[1] });
  }

  const seen = new Set<string>();
  return hits
    .sort((a, b) => a.index - b.index)
    .filter((hit) => !seen.has(hit.state.usps) && seen.add(hit.state.usps))
    .map((hit) => ({
      name: hit.state.name,
      usps: hit.state.usps,
      fips: hit.state.fips,
      jurisdictionCode: jurisdictionCodeFor(hit.state),
      matched: hit.matched,
    }));
}

/**
 * Compatibility entry point for `auto-promote.ts`, which reads `{ state, jurisdictionCode }`.
 *
 * It returns non-null whenever **any** state is named — that is the safety property, and it is what
 * the caller keys on to withhold. For a title naming one state it is exactly the old shape. For a
 * title naming several the two fields are deliberately placeholders that read sensibly inside the
 * caller's sentence and cannot be mistaken for a real `--jurisdiction` value: a rule binding Nevada
 * and Utah should not be scoped to Nevada because that was the first one found. Callers wanting the
 * actual list use `findNamedStates`.
 */
export function detectStateScope(title: string): { state: string; jurisdictionCode: string } | null {
  const states = findNamedStates(title);
  if (states.length === 0) return null;
  if (states.length === 1) return { state: states[0].name, jurisdictionCode: states[0].jurisdictionCode };
  return {
    state: `${states.length} states (${states.map((s) => s.name).join(", ")})`,
    jurisdictionCode: "<one policy per state; no single jurisdiction fits>",
  };
}
