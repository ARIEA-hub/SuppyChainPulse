# PEAS: what this system is as an agent

Derived 2026-11-19 from the original specification (`strict crosscheck all previously discussed points....docx`,
§1.2, §2, §4, §5), `README.md` (Governance), `docs/GUIDE.md`, `docs/CAPABILITIES.md`, the code, and
the development database. Each item says whether it is **stated** in the project, **built**, or
**inferred** by me. The specification states no numeric success targets, so the performance measures
below are inferred from what the system optimises and guards, and must be confirmed by you.

## The agent in one sentence

A human-supervised decision-support and execution agent that turns public signals (rules, tenders,
trade flows) into a reviewed shortlist of **who should be told what**, and drafts the telling. Two
loops share one body:

1. **Signal to contractor** (original spec): macro capital signals, privacy gate, spatial and semantic
   match, compliant outreach.
2. **Rule to requirement to supplier** (later direction): a regulatory change, or a stated need, is
   matched to supplier capability and drafted as an intimation, which a person approves.

Its type: a goal-based agent with utility trade-offs (cost, lead time) and **hard constraints that are
not traded off** (sanctions, consent, suppression). It does not learn from outcomes yet.

## Primary user: one, not three

Decided 2026-11-20, on your instruction to be "master of one". The specification names three personas.
The build and the conversation point to the first:

| Persona (spec section 2) | Evidence | Decision |
|---|---|---|
| **A. Industrial estimator or business-development lead** at a $5M to $50M trades or manufacturing business: non-technical, field-bound, wants alerts and one-click actions | Everything built since the matching engine serves this person's work: requirements, supplier capability, rule tracking, landed cost, inventory, health checks. Your own instruction was to specialise to supply-chain topics for "the companies using the platform" | **Primary** |
| B. Growth agency running multi-tenant client portfolios | Kanban studio and bulk sequences were never built (GUIDE: "Personas 1 to 3 ... advertised"). Multi-tenancy does not exist | Deferred |
| C. Developer integrating through an API | API portal never built | Deferred |

So "the companies using the platform" means **owner-operated industrial and trades businesses, reached
through their estimator or procurement lead**. This is my reading of the record; correct it if wrong.
Consequences: company profiles describe one company, not a portfolio; wording is plain and non-technical;
alerts are few and actionable.

## P: Performance measure

| # | Measure | Basis | Measured today? |
|---|---|---|---|
| P1 | **Relevance of what reaches a person**: precision of surfaced rules and matches (match F1 0.881 at threshold 0.78; reviewer acceptance of candidates) | stated: spec §3.1, calibration ledger | Match F1: yes, on 53 golden pairs. Reviewer acceptance: 2 of 243 candidates decided, so no |
| P2 | **Coverage**: relevant rules not missed | inferred | **No.** Nothing audits what triage left out |
| P3 | **Timeliness**: from publication to a person seeing it; and lead time left for the supplier | inferred from "act before the shortage" | Publication to retrieval averages 6.1 days across 243 candidates, but that reflects how far back each poll looked, so it is not yet a latency measure |
| P4 | **Claim accuracy**: no message states something our records or the register contradict | built (research track, approval guard) | Yes: claim ledger, live check at approval |
| P5 | **Compliance, as hard constraints**: no send to a suppressed, unscreened or unconsented recipient; complaint rate under 0.10%; bounce rate under defined lines | stated: README, health checks | Yes, enforced in triggers and checked by `ops:health` |
| P6 | **Honesty**: confidence and data quality stated as they are; "could not check" never reported as passing | built | Yes, by design and tests |
| P7 | **Outcome**: a supplier replies, a bid is made, a shortage is avoided | inferred; the spec's own pipeline ends at "RFP Submitted" | **No.** No reply, bid or outcome is captured |
| P8 | **Reviewer effort**: decisions per hour, queue length, time to decide | inferred | Partly: `reviewed_at` exists, queue exposure does not |

| P9 | **Respectful tone**: corrections are polite, specific and constructive, and never call the person or their work wrong, bad or careless | added 2026-11-20 on your instruction | Not yet. Existing refusals state facts but are blunt in places |
| P10 | **Law compliance with lawful alternatives**: when the system must refuse or warn, it also offers at least one lawful way forward, and never suggests anything that depends on misdeclaring origin, value or classification, or on avoiding screening or consent | added 2026-11-20 | Compliance (hard constraints): yes. Alternatives: no |
| P11 | **Willingness to speak up**: people tell the system when something went wrong or looks wrong, because it is safe to | added 2026-11-20 | Not built |

P1 to P3 and P7 are what personalisation would improve. P4 to P6, P9 and P10 must never get worse because of it.

### What "outcomes" (P7) means

An **outcome** is what happens in the world *after* the system shows something or sends something. It is
different from an **output** (an item shown) and from a **decision** (a person approving or declining).
Proposed set, all optional and none built, ordered by how soon each arrives:

| # | Outcome | How it is captured | Measured as |
|---|---|---|---|
| O1 | Delivery result: delivered, bounced, complaint, unsubscribe | automatic, already built | rates against the existing health lines |
| O2 | Did the recipient reply, and was it positive, negative or neutral | entered by a person first, automated later | reply rate and time to reply |
| O3 | Did the supplier act: confirmed capability, gave a quote, took an order | entered by a person | share of intimations leading to each step |
| O4 | Company-side result: shortage avoided, lead time met, realised landed cost against the forecast | entered by the company, optional | forecast error, and count confirmed by the company |
| O5 | Was our advice right: a claim later found wrong, or a correction needed | partly automatic (claim ledger), partly a person | corrections per 100 messages sent |
| O6 | Was the surfaced rule relevant to me: "relevant" or "not", with an optional reason | the company's own verdict | this is the **label** for personalisation |

Cautions: outcomes arrive weeks or months later; we record what happened and who said so, and **do not
claim credit** ("the platform saved you") unless the company confirms it; a missing outcome is "unknown",
never "no".

## E: Environment

| Part | What it is | Source |
|---|---|---|
| Rule sources | Federal Register API, EUR-Lex (CELLAR), India e-Gazette and DPIIT (PDFs), US state registers | built / registered |
| Tenders and awards | SAM.gov, USAspending, TED, UK Contracts Finder, CanadaBuys and others named as signal feeds | **stated: spec §5**; only some built |
| Trade and ports | IMF PortWatch (2,065 ports, 28 chokepoints) | built |
| Screening data | OFAC SDN list (19,431 parties) | built |
| Recipients | contractors and suppliers; their mailbox providers | built |
| Law | CAN-SPAM, CASL, GDPR-style privacy, sanctions strict liability | stated |
| People | operators with profiles; Amit as designated approver | stated: README Governance |
| **The companies that use the platform** | the "company traits and parameters" you mentioned | **not modelled**: there is no company, tenant or profile table |

Properties: **partially observable** (registers revise and correct; PortWatch has gaps), **stochastic**
(delivery, replies, rule timing), **dynamic** (rules change after publication, so claims go stale),
**sequential** (a rule becomes a requirement becomes an intimation), **multi-agent** (operators,
recipients, registers, mailbox providers), **partly adversarial** (sanctions evasion, spam
classification), **small data** (4 human decisions today, only 1 with a written reason).

## A: Actuators

| Action | Who decides | State |
|---|---|---|
| Write rule candidates | system | built |
| Promote a rule | system only under narrow gates (about 1 in 14); otherwise a person | built |
| Draft intimations | system | built; now quotes a date |
| Approve or withhold | **a person**; refused on a live conflict unless overridden with a recorded reason | built |
| Queue and send email | scheduled run is a **dry run that cannot send**; real sending is not scheduled | built |
| Hold or suppress | system, on screening, consent, bounces, complaints | built |
| Raise health alerts | system | built |

## S: Sensors

| Sensor | State |
|---|---|
| Pollers for Federal Register and EUR-Lex; PortWatch loader; OFAC loader | built |
| Bounce and complaint webhooks (SES, Postmark, Resend) | built |
| Operator decisions with reasons (candidate review, approval, withholding, overrides) | built |
| Register re-check (claim verification) | built; both registers answered live on 2026-12-04 |
| Heartbeats of scheduled jobs | built |
| **Replies, bids, supplier responses** | **missing** |
| A safe place to say "something went wrong or looks wrong" (see the ADR, safe-to-say section) | built, switched off pending legal review |
| **What a reviewer was shown, in what order** | built (0031): candidate queue and supplier list; nothing reads it yet |
| **Company traits** (products imported, origin countries, role) | record and library built (0030); **no screen collects them yet** |

## What to collect, set accordingly

| Gap | Why it matters | Proposed record (additive, not built) |
|---|---|---|
| Company profile | Tier 1 of the staging decision needs it; P1 and P3 cannot be personalised without it | `company_profiles`: role, sectors, HS chapters, origin countries; the company supplies it, with a stated purpose |
| Exposure | Offline evaluation is only valid if what was shown, and with what probability, was logged | `exposure_log`: item, who saw it, position, when, why it ranked |
| Outcomes | P7 is invisible without them | `outcome_events`: reply, bid, shortage averted, recorded by a person at first |
| Misses | P2 | a periodic audit sample of triaged-out rules, decided by a person |
| True latency | P3 | store first-seen time per source item, separate from the poll window |

Privacy: company profiles and outcomes are business data about named parties, so they follow the
existing rules (no personal data in logs, masked identifiers, purpose recorded).
