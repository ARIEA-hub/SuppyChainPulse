/**
 * What the system says when somebody tells it that something looked wrong.
 *
 * Two rules from ADR 0001 govern every sentence here, and tests enforce both:
 *
 *   Honest AND polite (rule 7): acknowledge the person's intent, state the fact neutrally, offer at
 *   least one way forward, leave the decision with them. Never call the person or their work wrong,
 *   bad or careless. Politeness never softens a fact into something untrue.
 *
 *   Lawful alternatives only (rule 8): every way forward is lawful. Nothing here depends on misdeclaring
 *   origin, value or classification, or on avoiding screening or consent. Where a professional should
 *   be consulted, it says so plainly.
 *
 * This wording needs a lawyer's review before the channel is switched on (docs/SAFE_TO_SAY.md).
 */

export const SAFE_TO_SAY_CATEGORIES = [
  "claim_looked_wrong",
  "rule_unclear",
  "rule_missed",
  "customs_or_classification_question",
  "supplier_or_screening_concern",
  "data_looks_stale",
  "tone_or_wording",
  "other",
] as const;
export type SafeToSayCategory = (typeof SAFE_TO_SAY_CATEGORIES)[number];

export const LAWFUL_ALTERNATIVES = [
  "correct_the_record",
  "redraft_message",
  "refresh_the_register_check",
  "ask_the_issuing_agency",
  "consult_customs_broker",
  "consult_trade_attorney",
  "voluntary_disclosure_with_counsel",
  "none_found",
] as const;
export type LawfulAlternative = (typeof LAWFUL_ALTERNATIVES)[number];

export const CATEGORY_LABEL: Record<SafeToSayCategory, string> = {
  claim_looked_wrong: "A claim in a message looked wrong",
  rule_unclear: "A rule was hard to read or apply",
  rule_missed: "A relevant rule seems to have been missed",
  customs_or_classification_question: "I am unsure how to classify, value or declare something",
  supplier_or_screening_concern: "A supplier or a screening result looks worrying",
  data_looks_stale: "Some data looks out of date",
  tone_or_wording: "A message read badly",
  other: "Something else",
};

export const ALTERNATIVE_LABEL: Record<LawfulAlternative, string> = {
  correct_the_record: "Correct our record",
  redraft_message: "Re-draft the message",
  refresh_the_register_check: "Refresh the register check",
  ask_the_issuing_agency: "Ask the issuing agency",
  consult_customs_broker: "Consult a customs broker",
  consult_trade_attorney: "Consult a trade attorney",
  voluntary_disclosure_with_counsel: "Ask counsel whether a voluntary correction is available",
  none_found: "I have not found a way forward yet",
};

export interface Guidance {
  acknowledgement: string;
  fact: string;
  alternatives: Array<{ code: LawfulAlternative; text: string }>;
  /** Where a professional should be consulted, said plainly. */
  professional?: string;
  /** Always present: the decision stays with the person. */
  decision: string;
}

export const DECISION_LINE = "What to do next is your decision; none of this is a requirement.";

const GUIDANCE: Record<SafeToSayCategory, Omit<Guidance, "decision">> = {
  claim_looked_wrong: {
    acknowledgement: "Thank you for raising it. Checking a message before it goes out is exactly the right moment to ask.",
    fact: "Each claim in a draft is checked against our records and, on request, against the issuing register. A disagreement is shown with what the record says.",
    alternatives: [
      { code: "correct_the_record", text: "Open the research brief for the requirement, compare the claim with the record it names, and correct the record if it is out of date." },
      { code: "redraft_message", text: "Withhold the draft with a reason and ask for a re-draft once the record is right." },
      { code: "ask_the_issuing_agency", text: "If the rule itself is unclear, the issuing agency's contact page says whom to ask." },
    ],
  },
  rule_unclear: {
    acknowledgement: "Thank you. Regulations are often written densely, and asking is a sensible response.",
    fact: "We show a rule's own title, source, document number and dates, and we say when something could not be checked.",
    alternatives: [
      { code: "ask_the_issuing_agency", text: "The issuing agency can say how it reads its own rule." },
      { code: "consult_customs_broker", text: "For a specific product, a customs broker can say how the rule applies to it." },
    ],
  },
  rule_missed: {
    acknowledgement: "Thank you. A rule we missed is exactly what we want to hear about.",
    fact: "Coverage of what we might have missed is not yet measured, and some sources have no machine interface, so gaps can exist.",
    alternatives: [
      { code: "correct_the_record", text: "Tell a reviewer the rule and where it was published, so a person can add it as a candidate and decide." },
      { code: "ask_the_issuing_agency", text: "The issuing agency's own register is the authoritative place to confirm whether a rule exists." },
    ],
  },
  customs_or_classification_question: {
    acknowledgement: "Thank you for asking early. Classification and valuation questions are common and worth settling before anything is declared.",
    fact: "This system does not classify goods, value them or give customs advice, and it will not suggest how to declare anything.",
    alternatives: [
      { code: "ask_the_issuing_agency", text: "Many customs authorities issue binding or advance rulings, which settle a classification in advance for the person who asks." },
      { code: "consult_customs_broker", text: "A licensed customs broker can classify and value the goods and file correctly." },
      { code: "consult_trade_attorney", text: "If something already declared may need correcting, a trade attorney can explain the lawful options where you are." },
      { code: "voluntary_disclosure_with_counsel", text: "Ask counsel whether a voluntary correction is available. Rules differ by country, so this is a question for a professional." },
    ],
    professional: "Please speak to a licensed customs broker or a trade attorney before declaring or correcting anything.",
  },
  supplier_or_screening_concern: {
    acknowledgement: "Thank you. Pausing when a supplier or a screening result looks worrying is the careful thing to do.",
    fact: "A recipient with a missing or non-clear screening result is held automatically, and nothing is sent to them.",
    alternatives: [
      { code: "correct_the_record", text: "Ask a reviewer to re-run the screening with the supplier's exact legal name and identifiers, which often settles a near-miss." },
      { code: "consult_trade_attorney", text: "If a sanctions match may be real, pause dealings and speak to a sanctions or trade attorney before going further." },
    ],
    professional: "A possible sanctions match is a legal question. Please involve a sanctions or trade attorney.",
  },
  data_looks_stale: {
    acknowledgement: "Good catch. Dates and registers do change after publication.",
    fact: "Register checks are shown with their age, and a check that could not be made is never shown as passing.",
    alternatives: [
      { code: "refresh_the_register_check", text: "Re-run the register check for the requirement to refresh it." },
      { code: "ask_the_issuing_agency", text: "Compare with the issuing register's own page, which is the authority." },
    ],
  },
  tone_or_wording: {
    acknowledgement: "Thank you for telling us how it read. Wording matters to the people who receive it.",
    fact: "Messages are drafted from records and approved by a person, and a person can edit or withhold any draft.",
    alternatives: [{ code: "redraft_message", text: "Edit the wording before approving, or withhold the draft with a reason and ask for a new one." }],
  },
  other: {
    acknowledgement: "Thank you for taking the trouble to say something.",
    fact: "Your report is kept as a category only, with no free text.",
    alternatives: [
      { code: "correct_the_record", text: "Tell a reviewer what you saw; they can check it against the records." },
      { code: "ask_the_issuing_agency", text: "If it concerns a rule, the issuing agency is the authority on what it says." },
    ],
  },
};

export function guidanceFor(category: SafeToSayCategory): Guidance {
  return { ...GUIDANCE[category], decision: DECISION_LINE };
}

/** What we promise. Shown on the page. Needs legal review before use (docs/SAFE_TO_SAY.md). */
export const PROMISES: readonly string[] = [
  "This system never reports you, your company or your suppliers to any authority, customer or other company, and takes no enforcement action.",
  "We keep a category and a way forward, not a story. There is no free-text box.",
  "Your name is kept only if you tick the box. It is off unless you choose it.",
  "Using the lesson, without your name, to improve the system is also off unless you choose it, and you can withdraw it at any time with your report code.",
];

/** What we cannot promise, said up front. Shown on the page. Needs legal review before use. */
export const LIMITS: readonly string[] = [
  "We cannot promise that nothing will ever be disclosed: a legal order can compel it.",
  "We cannot help with anything that is itself unlawful. If that is what is being asked, we point to a lawful route instead.",
  "This is not legal advice. Where a professional should be consulted, we say so.",
];

export const CONSENT_VERSION = "v1-draft-awaiting-legal-review";
export const CONSENT_TEXT =
  "Keep this lesson (the category, the way forward and the result, with no name and only the month) and use it to improve " +
  "how the system helps people. You can withdraw this at any time with your report code, and processing stops when you do.";
export const KEEP_NAME_TEXT =
  "Keep my name with this report. It is stored separately, read only for a stated reason that is recorded, and removed if I withdraw.";

export const isSafeToSayEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.SAFE_TO_SAY_ENABLED === "1";
