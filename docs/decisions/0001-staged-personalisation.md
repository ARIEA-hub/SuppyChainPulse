# 0001. Staged personalisation: public priors first, reasoned labels only, exposure logged

Status: **Accepted as written, 2026-11-20.** Rules 1 to 9 and the five tiers are binding. Acceptance builds nothing by itself.
Date: 2026-11-19. Inputs: `docs/PEAS.md`, `docs/PERSONALISATION_SOURCES.md`.

## Context

The system must be useful to a company on the day it starts, with no usage history, and then improve
from what people decide and why. The large recommenders do this: Instagram starts people on popular
content and graph neighbours of what they already like, then adapts to their first responses.

Our position, from `docs/PEAS.md`:

- **Data is tiny.** 4 human decisions, only 1 with a written reason; 243 rule candidates of which 2 are decided.
- **Three things are not recorded at all**: the company's own traits, what a reviewer was shown, and
  what happened afterwards (replies, bids).
- **Some outputs must never be traded off**: sanctions, consent, suppression, and claim accuracy.
- **Self-reinforcement is the known failure.** Retraining on what a system itself surfaced amplifies
  popularity and exposure bias; our rule is that automatic decisions are never labels.
- **Offline testing is weak.** Netflix reports offline results did not predict live results well, and
  our volumes are too small for live experiments. So the first methods must be simple and inspectable.

## Decision

Build personalisation in five tiers, each usable alone, each measured against the human decisions that
already exist. Do not start a tier until the one before it is measured.

| Tier | What | Learns from | Prerequisite |
|---|---|---|---|
| 0 | **Public priors**: the existing CFR trade map and triage, plus relatedness between a company's products and a rule's affected trades, and written classification rulings as text | nothing (public data) | licence checks below |
| 1 | **Ask the company about itself in categories**: role, sectors, HS chapters imported, origin countries. Not individual rules | the company's own statement | `company_profiles` |
| 2 | **A review queue ranked by reviewer decisions** (continuous active learning shape), seeded from Tier 0 or one example | human decisions with a written reason | about 50 reasoned decisions per outcome |
| 3 | **Small, logged exploration** so a ranking can be evaluated offline later | logged exposure | `exposure_log` |
| 4 | **Learning across companies, as aggregates only** | pooled counts, never raw items | evidence that it transfers |

### Rules that bind every tier

1. A label is a **human decision with a written reason**. Automatic promotions are never labels.
2. **Log exposure from the start**, before any model uses it: what was shown, to whom, in what order, and
   why it ranked there.
3. The hard constraints (P5) and claim accuracy (P4) are **filters applied after ranking**, never terms
   inside it. Personalisation can reorder what passes; it cannot widen what passes.
4. Every ranking must be **explainable in a sentence a reviewer can check**. A score alone is not enough.
5. Cross-company learning shares **aggregates**, not items, and not before Tier 2 is measured. Firm-network
   models have transferred poorly between countries.
6. Report **"not enough data"** rather than a ranking, below the label thresholds.
7. **Tone (added 2026-11-20).** Every correction, refusal or warning is honest *and* polite: it
   acknowledges the person's intent, states the fact neutrally with its source, offers at least one way
   forward, and leaves the decision with them. It never calls the person or their work wrong, bad or
   careless. Politeness never softens a fact into something untrue.
8. **Lawful alternatives (added 2026-11-20).** When the system must refuse or warn, it also offers a lawful
   way forward where one exists, with the legal basis named, and says plainly when a professional
   (customs broker, attorney) should be consulted. It never suggests anything that depends on misdeclaring
   origin, value or classification, or on avoiding screening or consent. A "workaround" means a lawful
   alternative, never evasion.

9. **Build or outsource: you choose, per part (added 2026-11-20).** Every part may be in-house, bought from
   a service or product provider, or done another way. Each outside dependency sits behind a small seam,
   and the choices are recorded in `docs/PROVIDERS.md`. A provider is never wired in, and no data is sent to
   one, without your yes; an outside model or service must still obey rules 1 to 8.

### Safe-to-say review (added 2026-11-20)

You asked for a review section where people can say that something went wrong or looks wrong without
fearing it will be reported, with the data kept for training and personalisation. I agree with the aim
and have adjusted two parts so that the reassurance is *true*; a reassurance that later proves false
would do more harm than none.

1. **What we can promise, and will.** The system never reports a person, their company or their
   suppliers to any authority, customer or other company, and takes no enforcement action. It responds
   with a lawful way forward first.
2. **What we cannot promise, and will say upfront.** That nothing can ever be disclosed: a legal order
   can compel it, and the EU whistleblower directive itself allows identity disclosure when national law
   requires it in investigations or court (with notice to the person where possible). Also, ongoing
   unlawful acts cannot be helped along; the system points to lawful routes instead.
3. **"Saved for training" must be said openly, and consented to.** Under the GDPR, pseudonymised data
   is still personal data and training needs a stated lawful basis; under India's DPDP Act, consent must
   be specific and not bundled, withdrawal must be as easy as giving it, and processing stops on
   withdrawal. So: say what is kept, why, who sees it, and let the person choose.
4. **Keep as little as the purpose needs.** Store a structured lesson (category of problem, the rule or
   lane involved, the lawful alternative found, the result), not a narrative that incriminates. Keep
   identity in a separate record, linked only by a key, readable by few. Train only on consented,
   de-identified lessons. A stored admission could be demanded in legal proceedings, so the less of it
   exists, the safer the person is; this is a design reason, not only a legal one.
5. **Respond as a just culture does.** Console for honest error, coach for risky habits, and only for
   reckless conduct advise professional counsel. Even then the response is "here is the lawful route".

Real precedents for the design: NASA's Aviation Safety Reporting System (reports held in confidence,
de-identified, used for learning, limited protection that has stated exceptions); US customs prior
disclosure, where voluntarily telling CBP before an inquiry reduces penalties but duties must still be
paid; and ISO 37002 whistleblowing guidance (confidentiality and protection from retaliation, voluntary
and complementary to local law). This needs a lawyer's review before it ships, especially on what can be
disclosed and on retention.

### What to record now, because it cannot be recovered later

Three additive records, each in its own migration, proposed and **not built**: `company_profiles`,
`exposure_log`, `outcome_events`. Plus a first-seen time per source item so latency is measurable.
These are collection only. No model reads them yet.

### Data sources, ordered by what is clear

| Order | Source | Use | Terms as verified |
|---|---|---|---|
| 1 | Already inside the project: CFR trade map, PortWatch, OFAC, our own decisions | Tier 0, 2 | ours |
| 2 | **UN Comtrade** | internal modelling | "may be used internally for research, analysis, processing, modelling and AI". No re-dissemination as-is; publishing a few tables or charts is fine; attribute "Source: UN Comtrade"; commercial exploitation needs UN permission; a paid dashboard is exempt only under 100,000 original records. **Customer-facing paid alerts built on its data are unclear: ask the UN before launch.** |
| 3 | **CEPII BACI** (202601, HS92 to HS22, 200 countries, CIF removed from imports) | relatedness for Tier 0 | Licence text **now read**: Etalab 2.0 allows commercial reuse, adaptation and redistribution, requiring attribution of the source and the date of the last update. Whether Comtrade's own terms still bind the underlying data is not stated by CEPII. |
| 4 | **USAspending** | who won which US award; buyer-to-supplier history | Recipient name, UEI, country, parent, NAICS, product/service code and obligation amount **confirmed** in the official data dictionary. Pre-built archives begin FY2007. No key. Repository labelled CC0-1.0; data terms not separately stated. |
| 5 | **TED** | EU awards | Codebook **now read**: winner name, national ID (newer forms only), address, country, SME flag, award value in EUR and CPV codes exist. Data is "as is" and unverified; values are only partly cleaned. Bulk XML packages exist; licence is CC BY 4.0 for the site's editorial content; the codebook states no licence. |
| 6 | **MultiEURLEX / EURLEX57K** | validating an EU relevance classifier | Zenodo and the card's prose say CC BY 4.0; the card header says CC BY-SA 4.0. Treat as the stricter until settled. EURLEX57K downloaded (see sources note). |
| 7 | **EU BTI**, **US CBP rulings** | reasoned classification text | EU page says valid and invalid decisions are public. No reuse terms or bulk access found for either. Do not store ruling text until settled. |
| 8 | **Open Supply Hub** | supplier facility priors | CC BY-SA 4.0 (share-alike): keep its data separable; 5,000 free downloads a year. |

## Alternatives considered

- **Wait for usage.** Rejected: the first reviewers get no help, and the data to learn from never starts.
- **Train a model now on everything the system has done.** Rejected: most of it is the system's own output.
- **Buy firm-level supplier data (Compustat, FactSet, ORBIS).** Deferred: cost and licence, and the
  one study found poor transfer across countries.
- **An LLM as the cold-start prior.** Not evaluated here. A candidate to test against reviewer
  decisions, with the explainability rule above, not a replacement for Tier 0.
- **Federated or differentially private sharing now.** Deferred: proposals only, and Tier 2 must be
  measured first.

## Consequences

- Early value comes from public priors and a company's own statements, not from learning.
- Personalisation will be visibly absent while data is thin, by rule 6.
- Collection starts now, so the data exists when a tier needs it.
- Licence work gates some sources; Comtrade's commercial question could constrain how trade data is
  shown to paying customers.

## How we will know it works

Measured against decisions people already make, as in `docs/PEAS.md`: reviewer acceptance rate in the
top N of the queue (P1), time from publication to a person seeing it (P3), reviewer effort (P8), and
audited misses (P2). A tier that does not beat the one below it on these is not kept.

## Primary user (decided 2026-11-20)

One user, not three: the **estimator or procurement lead at an owner-operated industrial or trades
business** (spec persona A). The agency and developer personas are deferred. Reasons and evidence are in
`docs/PEAS.md`. Everything above is shaped for this person: one company per profile, plain wording, few
and actionable alerts.

## Decisions (2026-11-20)

1. Staging accepted as written, with rule 9 added.
2. The three collection records and the first-seen time: build (migrations 0030 onward). Collection only; no
   model reads them. They are built as records and a small library; wiring them into the existing review
   screens touches existing files and waits for separate permission.
3. A written question to the UN about commercial use of Comtrade-derived indicators: **drafted as a Gmail
   draft only, never sent.** Sending is the user's act.
   *Update 2026-12-03:* sent by the user on 2026-12-01; the UN replied on 2026-12-02 that the application,
   as described, needs no premium subscription or re-dissemination licence. Scope and unanswered points:
   `docs/PERSONALISATION_SOURCES.md` section 10.
4. Safe-to-say: **build it, and note it for legal review.** It is built switched off (`SAFE_TO_SAY_ENABLED`
   unset), because this record's own condition is a lawyer's review before it ships. The claims that need
   that review are listed in `docs/SAFE_TO_SAY.md`.
