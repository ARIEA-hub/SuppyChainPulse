/**
 * ADR 0001 rules 7 and 8 as tests: honest and polite, and lawful alternatives only.
 * They apply to every category, so adding a category without following the rules fails here.
 */
import { describe, expect, it } from "vitest";
import {
  ALTERNATIVE_LABEL,
  CATEGORY_LABEL,
  LAWFUL_ALTERNATIVES,
  LIMITS,
  PROMISES,
  SAFE_TO_SAY_CATEGORIES,
  guidanceFor,
  isSafeToSayEnabled,
} from "@/lib/safe-to-say/guidance";

/** Words that would blame the person or their work. */
const BLAME = /\b(your fault|you were wrong|you are wrong|careless|negligent|incompetent|stupid|sloppy|irresponsible|you failed)\b/i;
/** Phrases that would suggest evading a rule. Guidance must never contain these. */
const EVASION = /(avoid(ing)? (the )?(screening|consent|check|duty|duties)|misdeclar|under-?declar|undervalu|under-?invoic|false(ly)? (declar|classif)|split (the )?(shipment|invoice)|transship|hide|conceal|work(ing)? around the (law|rule)|get around)/i;

const allText = (category: (typeof SAFE_TO_SAY_CATEGORIES)[number]) => {
  const g = guidanceFor(category);
  return [g.acknowledgement, g.fact, g.professional ?? "", g.decision, ...g.alternatives.map((a) => a.text)];
};

describe.each(SAFE_TO_SAY_CATEGORIES)("guidance for %s", (category) => {
  const g = guidanceFor(category);

  it("acknowledges the person, states a fact, offers a way forward, and leaves the decision with them", () => {
    expect(g.acknowledgement.length).toBeGreaterThan(20);
    expect(g.fact.length).toBeGreaterThan(20);
    expect(g.alternatives.length).toBeGreaterThanOrEqual(1);
    expect(g.decision).toMatch(/your decision/i);
  });

  it("never blames the person or their work", () => {
    for (const text of allText(category)) expect(text).not.toMatch(BLAME);
  });

  it("never suggests evading a rule", () => {
    for (const text of allText(category)) expect(text).not.toMatch(EVASION);
  });

  it("offers only recognised, real alternatives, never 'none found' as advice", () => {
    for (const alternative of g.alternatives) {
      expect(LAWFUL_ALTERNATIVES).toContain(alternative.code);
      expect(alternative.code).not.toBe("none_found");
    }
  });
});

describe("where a professional should be consulted", () => {
  it("classification, valuation and declaration questions point to a broker or an attorney, plainly", () => {
    const g = guidanceFor("customs_or_classification_question");
    expect(g.professional).toMatch(/customs broker/i);
    expect(g.professional).toMatch(/attorney/i);
    expect(g.fact).toMatch(/does not classify/i);
  });
  it("a possible sanctions match is called a legal question", () => {
    expect(guidanceFor("supplier_or_screening_concern").professional).toMatch(/legal question/i);
  });
});

describe("what is promised and what is not", () => {
  it("states the limits up front, including legal compulsion", () => {
    expect(LIMITS.join(" ")).toMatch(/legal order/i);
    expect(LIMITS.join(" ")).toMatch(/not legal advice/i);
  });
  it("makes no absolute guarantee that could later prove false", () => {
    for (const promise of PROMISES) expect(promise).not.toMatch(/\b(guarantee|anonymous|untraceable|nothing will ever|never be disclosed|completely safe)\b/i);
  });
  it("offers no free-text box", () => {
    expect(PROMISES.join(" ")).toMatch(/no free-text box/i);
  });
});

describe("labels and switch", () => {
  it("every category and alternative has a label", () => {
    for (const c of SAFE_TO_SAY_CATEGORIES) expect(CATEGORY_LABEL[c]).toBeTruthy();
    for (const a of LAWFUL_ALTERNATIVES) expect(ALTERNATIVE_LABEL[a]).toBeTruthy();
  });
  it("is off unless explicitly set to 1", () => {
    expect(isSafeToSayEnabled({})).toBe(false);
    expect(isSafeToSayEnabled({ SAFE_TO_SAY_ENABLED: "0" })).toBe(false);
    expect(isSafeToSayEnabled({ SAFE_TO_SAY_ENABLED: "true" })).toBe(false);
    expect(isSafeToSayEnabled({ SAFE_TO_SAY_ENABLED: "1" })).toBe(true);
  });
});
