# SupplyChainPulse — operator and engineer guide

Macro capital signals in, compliant matched contractors out, with route arbitrage, costing and
counterparty verification alongside.

This guide covers running it, the security model, every calculation it performs and what each one
can and cannot tell you. Where something is unproven or unbuilt, it says so — a guide that overstates
is worse than none.

---

## 1. Running it

### The short version

```bash
start.cmd
```

Double-click it, or run it from a terminal. It brings up PostgreSQL with PostGIS and pgvector,
Redis, the Python routing service, applies migrations, starts the web app and both workers, waits
until the app answers, and opens it. `stop.cmd` shuts it down and keeps your data.

### Developing

```bash
docker compose up -d     # infrastructure only, leaves port 3000 free
npm run dev              # the app, with hot reload
npm test                 # 640+ tests
```

The application services in the `app` compose profile use **Redis database 1**, so a running stack
cannot consume jobs the test suite is waiting for. If queue tests ever hang for 30 seconds, check
`docker ps` for stray workers first.

### Configuration

Everything is read at run time; the container image holds no secrets. Copy `.env.example` to `.env`.

| Variable | Required for | Without it |
| --- | --- | --- |
| `DATABASE_URL` | everything | the app will not start |
| `REDIS_URL` | the workers | queue jobs cannot be processed |
| `IDENTIFIER_ENCRYPTION_KEY` | storing GSTIN, PAN, bank details | **storing them is refused** — never stored in the clear |
| `OPERATOR_TOKENS`, `OPERATOR_SESSION_SECRET` | the operator console's controls | console is read-only |
| `OPENAI_API_KEY` | real embeddings, calibration | matching runs on synthetic vectors only |
| `ANTHROPIC_API_KEY` | outreach copy, verification pass | copy is not drafted |
| `OUTREACH_SENDER_*` | queueing any outreach | matches stay `detected`, no copy is paid for |
| `NOMINATIM_USER_AGENT` | free address search | pin-drop still works |
| `GOOGLE_MAPS_API_KEY` | precise address search | falls back to Nominatim or manual pin |
| `OUTREACH_WEBHOOK_SECRET` | the bounce webhook | endpoint returns 503 |

### Pages

| Route | What it is |
| --- | --- |
| `/operations?view=plain\|business\|technical` | pipeline state in three vocabularies |
| `/counterparties` | the register: who we trade with, how well identified |
| `/counterparties/new` | entry form with live identifier checks and map pin |
| `/requirements` | what we need, with how many suppliers could supply each |
| `/requirements/new` | record a specification, optionally assess suppliers at once |
| `/requirements/[id]` | ranked supply options, the gaps, and the drafted intimations |
| `/network` | map of facilities, counterparties, contractors, ports |
| `/command` | procurement and logistics dashboard |
| `/login` | operator sign-in |
| `/api/health` | liveness and database readiness |

---

## 2. Security model

### What is protected, and how

**Statutory and financial identifiers are encrypted at rest.** GSTIN, PAN, TAN, CIN, bank accounts
and the rest are stored as AES-256-GCM ciphertext with a per-value random IV. The plaintext is never
written to the database.

Lookups and uniqueness use a **keyed HMAC-SHA256 fingerprint, not a bare hash**. This matters more
than it looks: a PAN is ten characters with a published structure, so an unkeyed digest of one could
be enumerated offline in minutes — a "hashed" PAN column would be plaintext wearing a hat.

**Masking is the default.** Screens and API responses show `29**********1Z4`, never the whole number.
A GSTIN's mask deliberately hides the PAN embedded in its middle, which is the part that identifies
the holder.

**Reading a full value is an audited act.** `revealIdentifier` writes an append-only row naming who
looked and why *before* returning the plaintext. If recording the reveal fails, nobody sees it.

**Unconfigured means refused, not degraded.** With no `IDENTIFIER_ENCRYPTION_KEY`, storing these
numbers raises rather than falling back to plaintext. The same principle runs through the system:
no sanctions list means nobody is cleared; no operator token means the console is read-only.

### Leak paths that were closed

| Leak | Fix |
| --- | --- |
| Conflict errors echoed another counterparty's registration number | the message names the kind, never the value |
| Cross-check findings carried raw PANs into stored JSON and logs | `redactIdentifiers` masks identifier-shaped strings before storage or logging |
| A GSTIN's `facts` contained the embedded PAN in clear | `redactFacts` masks it |
| API responses echoed full values | responses carry masked values only |

### What this does not defend against

- An attacker holding **both** the database and the application key. Keep the key in a secrets
  manager, not beside the data.
- A compromised operator session. Sessions last 12 hours, are `httpOnly` and `sameSite=strict`.
- Anything at the infrastructure layer: there is no IaC, no secrets manager and no observability yet.

### Operator sessions

Tokens are configured (`OPERATOR_TOKENS="Name:role=token"`), not registered — there is no signup,
no password reset and no account enumeration surface. The session is an HMAC-signed cookie; removing
an operator from the configuration invalidates their session immediately, and the **role is read
from configuration on every request**, so a demotion takes effect at once rather than when the
session happens to expire.

### Profiles

Capabilities, not a ladder. The authority this system grants is not ranked: clearing a sanctions
review and approving a matching threshold are different jobs and neither implies the other.

| Role | Can do |
| --- | --- |
| `viewer` | Read the console. Change nothing |
| `data_entry` | Record counterparties, places and requirements |
| `risk` | Run screening, clear reviews, reveal identifiers |
| `approver` | Approve calibrations and intimations |
| `admin` | All of the above |

A risk reviewer cannot move the threshold that decides who gets contacted; an approver cannot read
bank details. Controls a profile cannot use are **not rendered**, and the route refuses the action
anyway — hiding a button is a courtesy to the reader, not a security measure.

```bash
npm run dev:credentials              # show the configured profiles and their tokens
npm run dev:credentials -- --issue   # generate one token per profile, written to .env
```

Issued tokens land in `.env` and `docs/dev-credentials.local.md`, both gitignored. These are
development credentials; a real deployment reads them from a secrets manager.

---

## 3. Compliance gates

Outreach passes through gates that each stop it independently. All are enforced **in the database**,
so no code path can bypass them.

| Gate | Rule |
| --- | --- |
| Suppression | an opted-out address is never contacted again |
| Denied-party screening | fail-closed; a new sanctions snapshot invalidates every earlier clearance |
| Consent | Canada and Australia require consent before the first message (CASL, Spam Act) |
| Verification hold | high scorers stating residential work are held, not dispatched |
| Footer and token | copy must contain a valid unsubscribe link issued for that address |

```bash
npm run compliance:load-lists          # OFAC SDN + alternates: ~19,400 parties, free, no key
npm run compliance:screen              # posture: what is loaded, who is cleared
npm run compliance:screen -- --stale   # screen everyone the gate would refuse
```

Loading a list **invalidates every clearance by design**. A clearance taken against last week's list
says nothing about this week's designations.

---

## 4. Matching and calibration

Cosine similarity over composite embeddings, with trade vocabulary and radius filters first.

- **≥ 0.82** → high priority, dispatched — *unless held for verification*
- **0.78–0.82** → secondary niche, verified before dispatch
- **below 0.78** → dropped

The threshold is only meaningful inside one embedding space, and that coupling is enforced.

**The 13 October calibration found what the threshold cannot fix.** The three worst false positives
scored **0.93–0.94**, above the dispatch threshold: an auto-body shop against structural welding, a
residential HVAC firm against a data hall, a residential roofer against a warehouse. The highest
negative outranks most true positives, so no cutoff separates them. What separates them is the
*setting*, which the contractor states in their own words — hence the hold.

```bash
npm run embeddings:preflight            # what a run would cost; calls nothing
npm run embeddings:calibrate -- --run   # measure against the golden set (spends ~$0.0001)
npm run calibrations                    # the ledger, and drift against the configured value
```

Approving a calibration requires a named person. Nothing promotes one automatically.

### Capability matching — a different question from §4

Semantic matching above asks *does this contractor's description resemble this signal*. Capability
matching asks *can this supplier's machines and materials actually produce this part*, which is a
question about envelopes, not about words. A supplier whose catalogue never mentions the item can
still make it; one whose marketing copy matches perfectly may be unable to hold the tolerance.

A requirement is a list of attributes, each with a comparator (`at_least`, `one_of`, `includes_all`,
`within_range`, `equals`) and a severity. Every supplier carries a capability record with process
envelopes — a range, a set, or a flag — and the assessment compares the two attribute by attribute,
producing one of:

| Gap | Meaning | Added lead time |
| --- | --- | --- |
| `within_envelope` | already inside what they do | 0 |
| `marginal_overshoot` | just outside, plausibly reachable | 2 weeks |
| `material_substitution` | a directed, named swap (SS316L for SS316) | 1 week |
| `process_missing` | the process is absent, not merely untuned | 8 weeks |
| `certification_missing` | capable in metal, not approved on paper | 16 weeks |
| `capacity_short` | can make it, not this many by then | 4 weeks |
| `hard_limit` | physically cannot | — |
| `unknown` | nothing stated either way | — |

Substitutions are **directed**: offering 316L where 316 is specified is safe — lower carbon resists
sensitisation at welds — while the reverse is not, so the pair is stored one way round only.

The verdict and the ordering key off *effort*, not closeness. A one-week grade swap outranks a
sixteen-week certification audit even when the second supplier looks nearer on paper, because in a
shortage the useful question is who can ship soonest. A supplier with any `hard_limit` is
`incapable`, is not listed as an option, and is counted separately so that *assessed and unable*
stays distinguishable from *not assessed*.

Each option states **what would have to change**, never a score. A buyer ringing a supplier needs
the sentence "your 316L would do", not "0.83".

### Intimations

Where a requirement is driven by a regulation with an enforcement date, the whole market needs the
same thing on the same day. Suppliers told early can reserve capacity rather than compete for it, so
sourcing drafts a message per contactable supplier — one wording for those who already qualify,
another that lists the changes for those who would have to adapt.

Nothing is ever sent. A draft must be approved or withheld by a profile holding
`approve_intimation`, withholding demands a reason, and a decision cannot be revisited — reversing
one quietly would erase why the current state is current. There is no sender; approval only queues.

```
drafted ──approve──▶ approved ──(no sender exists)──▶ sent
   └─────withhold──▶ withheld  (reason required)
```

---

## 5. Counterparty identification

Twelve identifier types, with the real check digits where they exist.

| Identifier | Check | Confidence reported |
| --- | --- | --- |
| GSTIN | check character computed (base-36, alternating weights) | `checksum` |
| LEI | ISO 7064 MOD 97-10 | `checksum` |
| PAN | structure + holder-type character | `format` |
| TAN, CIN, IEC, UDYAM, IFSC, EIN, DUNS, VAT | structure | `format` |
| Bank account | length and charset only | `format` |

**Cross-checking is the valuable part.** Indian identifiers interlock: a GSTIN embeds its holder's
PAN at positions 3–12, and an IEC *is* the PAN. Two documents naming different holders is caught
even when each is individually valid — which format checks alone never see.

Nothing is ever reported as `verified`. This system contacts no register, and only a penny-drop
proves a bank account belongs to the payee.

---

## 6. Places and precision

Every address records **how its coordinates were obtained**:

| Source | Meaning | Deliverable? |
| --- | --- | --- |
| `rooftop` | the provider resolved the building | yes, within tolerance |
| `manual_pin` | a person placed it on the map | yes |
| `range_interpolated` | estimated along a street | no |
| `geometric_centre` | the centre of a postcode or locality | no |
| `approximate` | provider was not confident | no |
| `unresolved` | no coordinates at all | no |

A postcode centroid and a surveyed factory gate are different facts, and they no longer share a
column. The map draws each position's uncertainty as a circle, so an unusable address is obvious.

**On geocoder choice:** the precision familiar from a modern checkout is Google Places, at roughly
$2.83 per 1,000 requests plus a billed terminating call. **Nominatim cannot autocomplete at all** —
it is search-then-pick. For an Indian industrial address, a pin placed by somebody who has visited
the site is frequently the most accurate option available, which is why it is first class rather
than a fallback.

---

## 7. Trade data

Real, not fixtures. From **IMF PortWatch** (public, free, no key, AIS-derived):

- 2,065 geolocated ports with LOCODEs and industry profiles
- 28 maritime chokepoints
- Daily port calls and import/export tonnage by vessel class

```bash
npm run trade:load-ports                 # reference layers
npm run trade:load-ports -- --days=365   # a year of daily throughput
npm run trade:load-ports -- --repoint    # point trade nodes at real ports
```

Sanity check after loading: the busiest ports should come back Singapore, Rotterdam, Shanghai,
Antwerp, Busan; the busiest chokepoints Taiwan Strait, Malacca, Korea Strait, Dover, Bohai. If they
do not, the ingest is wrong.

**Known data traps**, each of which failed silently once: `-0-` is OFAC's null; port shares are
published as percentages, not fractions; one real LOCODE is eleven characters; the daily layers
return dates as **strings**, not epoch milliseconds. The loader now refuses to report success after
parsing nothing.

---

## 8. Calculations

Every function is pure, unit-explicit and tested against hand-computable cases.

### Ordering and holding

**EOQ** — `economicOrderQuantity`. Wilson's formula, with ordering and holding cost balanced at the
optimum. Also reports `constraintPenalty`: what a supplier minimum actually costs you per year. The
cost curve is flat near the optimum, so this is usually small — worth knowing before negotiating.

**Price breaks** — `evaluatePriceBreaks`. Compares *total annual cost* per tier, not unit price. A
discount that triples average stock can cost more than it saves.

### Safety stock and disruption

**`safetyStock`** uses the full form:

```
σ_LTD = √( L·σ_d² + d²·σ_L² )
```

The second term is lead-time variability times the **square** of mean demand. The textbook
`z·σ_d·√L` assumes suppliers are never late — exactly the assumption that fails during disruption.
In the tested example, a supplier with two days of lead-time variability needs **three times** the
safety stock of a perfectly reliable one.

`leadTimeVarianceShare` reports which source dominates, because the remedies differ: demand noise
needs stock, supplier noise needs a second source.

### Coverage

**`inventoryCoverage`** answers "how long will it last", and flags `belowLeadTime` — the point at
which a shortage can no longer be avoided by ordering, only by expediting or rationing.

### Perishability and space

**`planFifoIssue`** simulates issue oldest-first and reports what expires unused. Ordering is by
**receipt date** (FIFO), not expiry (FEFO) — a different policy with different traceability
consequences, not silently substituted.

**`shelfLifeConstraint`** caps an order at what can be consumed before it expires, after subtracting
life used up in transit. Three weeks on a ship is three weeks gone.

**`storageConstraint`** checks volume *and* floor loading, and reports which binds. For dense goods
— steel, castings, batteries — weight runs out long before cubic metres, and more racking fixes only
one of those.

**`constrainedOrderQuantity`** reconciles all of them. A supplier minimum that exceeds what can be
stored or consumed is reported as **infeasible**, not rounded away: that is a negotiation, not
arithmetic.

### Landed cost

**`landedCost`** gets two accounting points right:

1. **Duty compounds.** Basic customs duty is charged on CIF (goods + insurance + freight), the
   surcharge on the duty, and IGST on all of it together. A headline rate applied to the invoice
   understates the real cost, and the gap widens with freight.
2. **Recoverable tax is not cost.** Creditable IGST belongs in working capital, not inventory value.
   Capitalising it overstates cost of goods sold and understates gross margin — but it is still cash
   out of the door, so `cashOutlay` reports it separately.

**`transitTime`** adds legs in *variance*, and reports the 95th percentile alongside the mean.
Planning to the mean means being late about half the time.

**`workingCapital`** computes the cash conversion cycle. Ten days less stock and ten days longer
supplier terms are worth exactly the same, which the purchase price never shows.

### Maintenance and breakdown

Weibull reliability, because **MTBF is not a schedule**. At β = 1, 63% of units fail before the mean
— servicing at MTBF services most machines after they have already broken.

| Regime | β | Correct response |
| --- | --- | --- |
| Infant mortality | < 1 | commissioning and quality. Preventive replacement makes it **worse** |
| Random | ≈ 1 | condition monitoring or run to failure. Age tells you nothing |
| Wear-out | > 1 | a preventive interval pays |

`optimalPreventiveInterval` **refuses to return an interval** for β ≤ 1 — any finite number would be
a schedule for discarding healthy parts.

`forecastSpares` uses **conditional** failure probability (given the unit survived to its current
age), not the unconditional figure, which badly understates risk for an old machine. Spare counts
come from the Poisson distribution, so the service level means what it says.

`fitWeibull` uses median-rank regression and **refuses to fit from fewer than three failures**.

### Product compatibility

`evaluateCompatibility` matches specifications with real unit conversion. Three rules:

1. **Missing is not passing.** An unstated pressure rating is `indeterminate`, never compatible.
2. **Units are converted, never assumed.** 500 L/min and 30 m³/h are the same number.
3. **Blocking and advisory differ.** The verdict comes from blocking attributes; the score is for
   ranking only. A part can score 0.9 and be unusable.

Temperature is treated as **affine** (C to F has an offset), and exact definitions are used exactly
(an inch is 25.4 mm, a pound 0.45359237 kg).

### Precision notes

Two floating-point traps are handled explicitly, both the same class as the matcher's
`SIMILARITY_TOLERANCE` for pgvector's float4 storage:

- 500 L/min converts to **29.999999999999996** m³/h, so an exact `>= 30` comparison rejects a
  perfect match. Boundary comparisons carry a 1e-9 relative tolerance.
- The inverse normal uses Acklam's approximation **without** a refinement step, because refining it
  with a less accurate `erf` made it worse by two orders of magnitude. A correction must be more
  accurate than what it corrects.

---

## 9. What is not built

Stated plainly, because a guide that implies completeness is misleading.

- **No email sender.** Nothing is ever actually sent. No SPF, DKIM or DMARC.
- **Suppliers are never screened unless linked to a contractor.** The approval trigger refuses an
  intimation for a counterparty whose linked contractor has no current clear screening result, but a
  supplier with no such link is not screened at all. Approving one is a human judgement with no gate
  behind it — see §3.
- **No infrastructure as code, secrets manager or observability.** Credentials sit in `.env`.
- **Personas 1–3** (mobile alert feed, Kanban studio, API/webhook portal) are advertised on the
  landing page and do not exist.
- **Hazard zones and lane geometry are empty.** Lanes therefore report as `unassessed` — which the
  system is careful to distinguish from safe.
- **Nothing is ever `verified`** against an issuing register.

---

## 10. Operational cautions

- **Re-seeding the demo writes synthetic vectors.** Run `npm run embeddings:reembed` afterwards or
  the matcher correctly finds nothing.
- **`tests/db/schema.integration.test.ts` hardcodes the migration list and the geography columns.**
  Every new migration must be added there.
- **The test suite drops the public schema**, and refuses to run against a database whose name does
  not contain `test`.
- **Nothing bills by accident.** `npm test` never reaches a paid API; CI sets no API keys, so a test
  that tries fails the build.
