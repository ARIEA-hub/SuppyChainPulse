# Safe-to-say: a place to say something went wrong or looks wrong

Status: **built, switched off, awaiting legal review.** You asked for it to be built and noted for
review. It stays off (`SAFE_TO_SAY_ENABLED` unset) because ADR 0001 sets a lawyer's review as the
condition for it shipping. Switching it on is one setting, and it is yours to make after that review.

## What it does

A signed-in person can say, in categories, that something looked wrong (a claim in a message, a rule that
was hard to apply, a classification question, a worrying screening result) and receive a polite, specific,
**lawful** way forward. They can optionally keep their name with the report and optionally let the lesson,
without their name, help improve the system. Both are **off unless ticked**, and consent can be withdrawn
with the report's code, which also erases the name.

## What it deliberately does not store

- **No free text.** A narrative can incriminate; a category cannot. What is kept is a coarse category, the
  lawful way forward chosen, and the result.
- **No name by default.** Identity lives in a separate table, written only if the person ticks the box.
- **Nothing is reported to anyone.** No code path sends a report to an authority, a customer or another
  company, and none takes enforcement action. This is stated on the page, along with what cannot be promised.

## What the page tells people it cannot promise

That nothing can ever be disclosed: a legal order can compel it. And that it will not help with something
that is itself unlawful; it points to a lawful route instead.

## Who can read a name

Identities are read only through one library function, which writes an append-only access record (who and
why) before returning anything. No page or route exposes it. Restricting the table to a database role is a
deployment step that is not done.

## What a lawyer must review before it is switched on

1. **The promise and the limits text** (`PROMISES` and `LIMITS` in `lib/safe-to-say/guidance.ts`). Is
   "never reports" true for this operator in every place it will be used, given any mandatory-reporting
   duties (sanctions, anti-money-laundering, others)?
2. **The consent wording**, against the GDPR (pseudonymised data is still personal data; a stated lawful
   basis; a data-protection assessment) and India's DPDP Act (specific, unbundled consent; withdrawal as easy
   as giving it; processing stops on withdrawal). Which countries will users be in?
3. **Retention.** No period is set. A period, and what happens under a legal hold, must be decided.
4. **Whether even the categories could be incriminating** in some settings, and whether keeping a name with a
   category creates any exposure for the person or for the operator.
5. **The guidance wording** (`lib/safe-to-say/guidance.ts`), especially where it says to consult a customs
   broker or a trade attorney, so it is not read as legal advice, and where it names lawful routes such as
   binding rulings.
6. **Whether to build or outsource.** Specialist whistleblowing and ethics-line providers carry their own
   confidentiality and legal-process commitments. A lawyer should compare them with this in-house design
   (see `docs/PROVIDERS.md`).

## Design rules this implements (ADR 0001, rules 7 and 8)

Honest and polite: acknowledge the person's intent, state the fact neutrally, offer at least one lawful way
forward, leave the decision with them, never call the person or their work wrong or careless. Never suggest
anything that depends on misdeclaring origin, value or classification, or on avoiding screening or consent.
Tests enforce the wording rules on every piece of guidance.
