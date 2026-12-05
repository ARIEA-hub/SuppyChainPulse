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
| `/operations?view=plain\|business\|technical` | pipeline state in three vocabularies, silent failures included |
| `/counterparties` | the register: who we trade with, how well identified |
| `/counterparties/new` | entry form with live identifier checks and map pin |
| `/requirements` | what we need, with how many suppliers could supply each |
| `/requirements/new` | record a specification, optionally assess suppliers at once |
| `/requirements/[id]` | ranked supply options, the gaps, and the drafted intimations |
| `/network` | map of facilities, counterparties, contractors, ports |
| `/command` | procurement and logistics dashboard |
| `/safe-to-say` | switched off until legally reviewed |
| `/data` | port-flow series, quality and findings |
| `/login` | operator sign-in; with `REQUIRE_SIGN_IN=1` (production) needed to read anything |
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
- Anything at the infrastructure layer beyond the one-server stack in `docs/DEPLOYMENT.md`: no managed
  secrets service, off-site backups or alerting.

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
| Delivery | re-runs all of the above at the moment of sending, against the address on file *now* |
| Double-send | one live or successful delivery per message, enforced by a unique index |

```bash
npm run compliance:load-lists          # OFAC SDN + alternates: ~19,400 parties, free, no key
npm run compliance:screen              # posture: what is loaded, who is cleared
npm run compliance:screen -- --stale   # screen everyone the gate would refuse
```

Loading a list **invalidates every clearance by design**. A clearance taken against last week's list
says nothing about this week's designations.

### Sending

Two queues feed one sender: matches the pipeline put in `outreach_queued`, and intimations a person
approved. Both are commercial email and both face the same gate, because the law does not care which
part of the system wrote the message.

**Every message that leaves is a row in `email_deliveries` first**, written before the provider is
called and settled after. The compliance checks run on insert, so copy composed days ago cannot
outrun an unsubscribe that arrived since — and a sender with a bug, a script run by hand, or a worker
nobody has written yet all hit the same wall.

| Provider | Sends? | Needs |
| --- | --- | --- |
| `file` | no — writes `.eml` to `EMAIL_OUTBOX_DIR` | nothing. The default |
| `postmark` | yes | `POSTMARK_SERVER_TOKEN` |
| `resend` | yes | `RESEND_API_KEY` |
| `ses` | yes | `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` |

These are exactly the three providers whose bounce and complaint webhooks are already parsed (§3).
Adding a fourth that can send but whose bounces nobody reads would quietly destroy a sending domain's
reputation, so the two lists are deliberately the same list.

```bash
npm run outreach:send                                  # what is queued, sent, stuck
npm run outreach:send -- --dry-run                     # compose and gate everything, send nothing
npm run outreach:send -- --send --by="Amit"            # actually send
npm run outreach:send -- --stuck                       # claimed and never settled
```

`--send` is required, and `--by` with it: the ledger records who ran it. With `EMAIL_PROVIDER` unset
the provider is `file`, so a deployment that has never thought about email cannot mail anybody by
accident. Messages are plain text with no HTML part — an HTML message invites a tracking pixel, and
this system does not report who opened anything.

**Why the delivery row is committed before the provider call.** If the two shared a transaction, a
crash in between would roll back the record of an email that had already gone out — the one failure
that cannot be repaired, because nothing left behind would say it happened. A row stuck in `sending`
instead says "we do not know", which is true. `--stuck` lists those, and settling one requires a
person to say which way they are calling it and why:

```bash
npm run outreach:send -- --settle=<id> --delivered --by="Amit" --note="SES console shows it went"
npm run outreach:send -- --settle=<id> --lost      --by="Amit" --note="no record at the provider"
```

Sending twice is prevented by a partial unique index on `(channel, subject_id)` covering live and
successful rows, not by any check in the sender. Two senders racing produce one delivery and one
unique violation. A failed attempt frees the slot; a successful one closes it forever. The ledger is
append-only: a settled delivery cannot be deleted, re-opened, or have its result rewritten.

**A counterparty with no `contact_email` can be matched and ranked but never contacted.** The sender
reports it as a refusal rather than skipping it quietly, because a supplier nobody can reach is a
gap in the data, not a fact about the supplier.

### Sender authentication

Everything above can be right and the message still lands in spam if the domain cannot prove it
sent it. Since February 2024 Gmail and Yahoo require SPF **and** DKIM, a DMARC record, one-click
unsubscribe (already sent), and a complaint rate under 0.3%.

```bash
npm run outreach:dns            # the records this configuration needs, and what is published
npm run outreach:dns -- --check # exit 1 unless SPF, DKIM and DMARC all pass
```

**The sender refuses to run on a domain that fails this.** Not pedantry: a domain that earns a spam
reputation keeps it long after the records are fixed, so the cheap failure is refusing to send and
the expensive one is sending. `EMAIL_SKIP_DNS_CHECK_REASON` overrides it — a reason string, not a
flag, because the only honest override is one somebody will write down, and it is logged.

DKIM is **verified, not generated**: the key pair is made by the provider when the domain is added,
so set `EMAIL_DKIM_SELECTOR` to the selector they give you. SPF and DMARC values are printed ready
to publish. DMARC is recommended at `p=none` to start — `reject` published before the reports
confirm every legitimate sender is aligned does not harden the domain, it silently destroys mail
the organisation meant to send.

**"Missing" and "could not check" are different answers.** A blocked resolver reports `unchecked`
with the reason, never `missing`. The first run of this checker said github.com had no SPF and no
DMARC, because the host it ran on refuses outbound DNS — had that stood, it would have sent an
operator to publish records that were already there.

### Silent failures

The operations page already reports the *loud* things: a gate that blocks outreach says so, in
words, in all three views. What it could not report is something that stopped **without saying
so** — and scheduling makes that the likeliest kind of failure, because it removes the person who
used to notice by typing the command. A poll that dies at 03:00 every night leaves exactly the
evidence of a poll that never existed.

```bash
npm run ops:health                       # human-readable
npm run --silent ops:health -- --json    # for a monitor; --silent drops npm's own banner
```

Three checks, deliberately narrow — not a metrics system:

| Check | Looks for | Needs attention | Blocked |
| --- | --- | --- | --- |
| `source-freshness` | a pollable regulatory source with no *successful* poll | more than `HEALTH_SOURCE_STALE_DAYS` (3) | — |
| `stuck-deliveries` | an email claimed and never settled | any `sending` older than `HEALTH_STUCK_DELIVERY_MINUTES` (15) | — |
| `complaint-rate` | spam complaints and hard bounces among mail actually sent | complaints ≥ 0.10%, or bounces ≥ 2% | complaints ≥ 0.30%, or bounces ≥ 5% |

They appear on the operations page in all three vocabularies, and `ops:health` exits with a code a
monitor can act on, in the Nagios convention: **0** fine, **1** needs a person, **2** blocked (stop
sending), **3** could not check.

Three rules the code is arranged around:

- **Severity is computed once.** A check returns a *status*; `severityFor` is the only function that
  turns one into a severity, and `runHealthChecks` its only caller. The readout copies that value
  into the plain, business and technical wordings, so the plain view cannot be more reassuring than
  the technical one — not by discipline, but because there is nowhere to write a different answer.
- **A failed check is not an absent problem.** A check that throws, or cannot reach what it reads,
  reports `could_not_check` with severity `attention`. It never reports `ok` and never leaves the
  list: an unreachable database exits **3**, not 0. An invalid `HEALTH_*` setting also exits 3.
  Likewise a check whose own *wording* throws is shown with the failure in its text rather than
  dropped.
- **No data is not zero.** With nothing sent in the window there is no complaint rate, and it is
  reported as `no_data` — worded as "nothing to measure", carrying no percentage in any view.

**The complaint thresholds are Gmail's, verified on 2026-11-03** against Google's sender
guidelines: keep the spam rate under **0.10%**, and never reach **0.30%**. They are constants, not
settings, because another party's limits should not be loosenable by whoever is reading the page.
Two things Google does *not* say, and the check is honest about both: it gives **no bounce
threshold** (the 2% / 5% defaults are this system's own, labelled as such, and configurable), and it
does not specify the denominator. The rate here is the complaints and hard bounces among the
recipients of mail **sent in the window**, divided by messages sent — so a suppression from an
unrelated source, such as a manual entry, cannot inflate the rate of mail we actually sent. On a
small volume one complaint is a large percentage; the wording says how noisy that makes it, and a
headline never claims "hardly anyone" from a handful of emails.

**Staleness is judged from the last success, never the last attempt.** A job that fails every night
attempts every night; a check reading attempts would call it healthy. `job_heartbeats` records, per
job, the last attempt, the last success, the last error and the current failure streak
(`lib/jobs/heartbeat.ts`). A manual `npm run regulatory -- --poll` counts too: the later of that and
the heartbeat is what the freshness check reads.

**Adding a check is adding one entry** to `HEALTH_CHECKS` in `lib/operations/health.ts` — an `id`, a
`label`, an `evaluate` that reads whatever it reads, and a `describe` that words the result three
ways. The snapshot, the readouts, `ops:health` and the shared-severity tests all iterate that list.
The backup-age check lives in the production stack instead, as the backup service's health (`docs/DEPLOYMENT.md`).

Settings, all optional: `HEALTH_SOURCE_STALE_DAYS`, `HEALTH_STUCK_DELIVERY_MINUTES`,
`HEALTH_COMPLAINT_WINDOW_DAYS`, `HEALTH_BOUNCE_ATTENTION_PERCENT`, `HEALTH_BOUNCE_LIMIT_PERCENT`.

### Scheduled jobs

```bash
npm run worker:scheduler                  # the worker (compose: the worker-scheduler service)
npm run jobs -- --status                  # what is registered, and when each job last succeeded
npm run jobs -- --run=regulatory-daily    # run it once now, exactly as the scheduler would
npm run jobs -- --run=send-dry-run        # the report, now; sends nothing
```

Two jobs, daily at 11:00 and 11:30 UTC (`SCHEDULER_REGULATORY_CRON`, `SCHEDULER_SEND_REPORT_CRON`,
`SCHEDULER_TIMEZONE`), on BullMQ job schedulers in the app's Redis database:

- **`regulatory-daily`** polls every enabled, pollable register (the Federal Register, EUR-Lex), then
  promotes what qualifies from sources with auto-promotion on. It is one job, not three, because the
  order is the requirement: promotion should see what the polls just brought in, and a single job
  gives that without relying on staggered clock times. Each step still has its own heartbeat
  (`poll:US_FEDERAL_REGISTER`, `poll:EU_EURLEX`, `auto-promote`), so a healthy poll of one register
  cannot mask a dead poll of another.
- **`send-dry-run`** writes what is waiting to the log, then runs every compliance gate over it and
  rolls back. It cannot send, for two independent reasons: `dryRun: true` is a literal in the job,
  and the provider it is handed refuses to deliver. **Real sending is not scheduled and no setting
  schedules it**; a test asserts the schedule holds nothing else, so putting a send on a timer would
  be a visible change to that list.

**Failures are never swallowed.** A failing step does not stop the others — a register being down
should not stop the other being polled, or the queue being promoted — but it is written to
`job_heartbeats`, logged at error level, and then fails the job, which engages the queue's retry
(three attempts, ten-minute exponential backoff) and its own failed-job record. A step that cannot
even record its attempt means the database is unreachable and the job throws.

Auto-promotion needed particular care, because `autoPromotePending` is built to *keep going*: when
promoting one candidate throws — the embedding provider is down — it records "left for review" with
the error as the reason and moves on. Right for a person reading the list; wrong for a timer, where a
missing embedding key would turn every qualifying rule into a quiet "left for review" for as long as
nobody looked. So the embedding provider is built **before** anything is considered, and a missing
`OPENAI_API_KEY` fails the step even with nothing waiting; and afterwards any candidate left for
review for a reason that is not one of the five review gates is an unexpected refusal and fails the
step. The five gates are pinned by a test that runs each against the real function, so a reworded
gate cannot silently become a failure, nor a failure a gate.

The worker **starts without an embedding key** rather than refusing to: one that exited would stop
the polls as well and leave only a restart loop as evidence. It polls, fails promotion loudly each
day, and `ops:health` reports it.

**Surviving restarts without duplicating.** Schedules are upserted by id, so registering on every
start updates in place. Verified against a real Redis and the real worker process: after four starts
there were exactly two schedulers and two pending runs. If the worker is down across a tick the one
overdue job runs when it returns — there is no backlog of missed days, which for "anything new since
last time" is exactly right. Registration also *removes* any scheduler no longer in the registry, so
a renamed schedule cannot stay in Redis firing a job nobody expects.

**Nothing a scheduled job logs is a recipient.** The database's gate errors name the address they
refuse, which is right for an operator at a terminal and wrong for a log line that outlives them.
Everything the report logs passes through a redacting logger, and items are identified by id.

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

A draft states the deadline as the actual date ("400 units by 2027-03-31"), never as "within N weeks":
an interval is true only on the day it is written and wrong once the draft has sat. With no needed-by
date recorded the draft states no deadline at all; no date is ever defaulted. Drafts written before
this change are left as they are and the research check reports their "within N weeks" as stale.

Nothing is ever sent. A draft must be approved or withheld by a profile holding
`approve_intimation`, withholding demands a reason, and a decision cannot be revisited — reversing
one quietly would erase why the current state is current. There is no sender; approval only queues.

```
drafted ──approve──▶ approved ──(no sender exists)──▶ sent
   │       (reason optional)
   └─────withhold──▶ withheld  (reason required)
```

**Approval is refused while a claim in the draft contradicts our records** (migration 0029): say the
quantity was changed after drafting. The check is live, uses our own records only (no register is
contacted), and the refusal names the claim and what the record says. Stale, unverified and
could-not-check claims do not block. Fix the record or re-draft; or approve with the "despite a
conflict" box ticked and a written reason, which is kept with who, when, why and which claim in
`approval_overrides` and cannot be edited afterwards. Withholding is never blocked.

An approval may carry a written reason (migration 0028). It is optional: forcing text would put "ok"
in the column. A blank reason is stored as nothing, never as an empty string. An approval *with* a
reason is a usable label for the learning loop; one without is not (see `docs/CAPABILITIES.md`).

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

### Jurisdiction boundaries

Sixty-one are loaded from official sources: US Census TIGER/Line 2024 — the national boundary
(`US-FEDERAL`), Franklin County, Ohio, and **all fifty states, the District of Columbia and
the five territories** (`US-AL` … `US-WY`, `US-DC`, `US-PR`, `US-GU`, `US-AS`, `US-MP`, `US-VI`) —
plus ABS ASGS Edition 3 (`AU-NSW`) and Eurostat GISCO 2024 (`IN`, `EU`). A policy reaches a
contractor only through `ST_Intersects` against one of these, so a missing boundary is not a
cosmetic gap — it means the rules of that place reach nobody.

The US state targets are **generated from one table** (`lib/geo/us-states.ts`, keyed by FIPS code)
rather than written out, because the list is a fact about the country and not a decision. The same
table supplies the names the state guard (§9) matches, and a test asserts every state it can name
has a boundary target, so the two cannot drift apart again.

`npm run boundaries:verify` checks every loaded area against a figure that does not come from the
loader — for US states, the Census Bureau's own `ALAND + AWATER`, computed on its own projection.
The latest run: **all fifty-six US areas agree with Census to within 0.01%**, `AU-NSW` to 0.02% and
`EU` to 0.18%. Three results are not like that and are worth knowing: `IN` is 2.97 million km²
against the 3.29 million India claims (a depiction difference, not a missing mainland — see below);
Florida's TIGER area is 184,934 km² against 170,312 in an unrelated published list, because TIGER's
legal boundary includes offshore state waters (its *land* area matches the published figure, so
nothing is missing from the polygon); and Hawaii is 0.35% above the same list for the same reason.

**A boundary can be valid and wrong.** `ST_BuildArea` does not node its input. GISCO's India record
has rings that cross at the disputed boundaries, so it polygonised into the fragments that happened
to close and silently discarded the mainland: **10,319 km² against an expected 2.97 million**, and
`ST_IsValid` called the result *Valid Geometry*. The repair check could never have caught it,
because nothing was malformed. `ST_Node` + `ST_UnaryUnion` before building fixes it and is a no-op
for well-formed records — every US and Australian boundary is unchanged to the square kilometre.
The EU was wrong the same way and quietly gained 355,000 km² when the fix landed.

The lesson is the one this codebase keeps relearning: a number that looks plausible is not checked.
India at 10,319 km² only announced itself because somebody compared it to what India is.

**GISCO depicts disputed boundaries from an EU statistical standpoint**, which is not necessarily
the depiction required of maps published in India. It is used here to decide which jurisdiction a
point falls in, never to draw a map. If this system ever displays an Indian map, Survey of India
data should replace it.

### Address precision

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

## 9. Official rule sources

Everything downstream of a policy was built before anything fed it: a requirement cites a policy,
the intimation names the rule and its enforcement date, the sender delivers it (§3). Until now the
only thing filling `regulatory_policies` was the demo seed, so the first link in that chain was a
person typing.

```bash
npm run regulatory                    # sources, and what is waiting
npm run regulatory -- --sources       # what is registered, and on what terms
npm run regulatory -- --poll          # fetch new final rules into the queue
npm run regulatory -- --pending       # the queue
npm run regulatory -- --show=<id>     # one document in full
npm run regulatory -- --promote=<id> --trades=hvac,plumbing --by="Amit"
npm run regulatory -- --dismiss=<id> --by="Amit" --note="agriculture, no trade we serve"
npm run regulatory -- --trade-map          # the CFR table automation relies on
npm run regulatory -- --auto --dry-run     # what would promote itself, and why the rest would not
npm run regulatory -- --auto               # promote what qualifies, unattended
npm run regulatory -- --auto-list          # what has gone through unattended
```

### What is connected, and what is not

| Source | Interface | State |
| --- | --- | --- |
| US Federal Register | free JSON API, no key | **connected**, polling and auto-promotion on |
| EUR-Lex (CELLAR) | free SPARQL, **no registration** | **connected**, polling; no auto-promotion |
| Indian e-Gazette | none published | registered, manual |
| DPIIT Quality Control Orders | none published | registered, manual |
| US state registers | no uniform interface | registered, manual |

**EUR-Lex needs no registration.** An earlier note here said it did; that is true of the separate
SOAP web service and false of the Publications Office CELLAR SPARQL endpoint, which answered an
anonymous query on 26 Oct 2026.

Two things differ from the Federal Register and both change the mapping. **Entry into force is
often staged** — Regulation (EU) 2026/2202 carries both 2026-10-22 and 2027-10-23 — so an act can
have several dates, the earliest is taken, the rest are kept, and a staged act never
auto-promotes. **Corrigenda look like rules**: a CELEX ending `R(01)` corrects an earlier act
rather than creating an obligation, and they are dropped.

CELLAR also returns sentinel dates. `1001-01-01` appears where entry into force is not stated, and
Regulation (EU) 2026/2108 carries it alongside three real dates — taking "the earliest" without
filtering would have put the year 1001 into a date quoted to a supplier.

EU acts carry no CFR citation, so the CFR triage and trade map cannot read them. They are triaged by
directory code instead (see *EU triage* below), but the trade map has nothing to say about them, so
every promotion is a person's, and `auto_promote` is off for this source.

A disabled source is still registered, with its terms. A registry that lists only what is easy to
poll implies the rest does not exist, and an operator entering an Indian rule by hand still needs
to know where it came from. **Quality Control Orders** are listed because they are the Indian
instrument that most directly creates the demand this platform exists to anticipate: once a QCO is
in force a product may not be made or sold without BIS certification, on a stated date.

The registry is a table, not code, so adding a source is an operations act with a licence note
attached. Only final rules are fetched: a proposed rule has no enforcement date and may never take
effect, so telling a supplier to prepare capacity for one is telling them to prepare for a guess.

### What promotes itself, and what waits

The earlier position was that nothing may become a policy without a person, because a rule "states
an agency and a CFR part, not `hvac`". That was half right. It is true of the **prose** and false
of the **citation**: 40 CFR 745 is lead-based paint and always will be, and the trades that touches
do not depend on anyone's judgement.

So a table of CFR parts whose subject matter is fixed carries the trades each implies
(`npm run regulatory -- --trade-map` prints it). Four conditions, all required, and any one missing
and the candidate queues exactly as before:

1. the source has `auto_promote` switched on — off by default, per source;
2. CFR triage put the document `in_scope`;
3. the title names no US state, district or territory;
4. the trade map matched its citation at **`certain`** confidence, the weakest of its matches;
5. the register itself stated an enforcement date.

Condition 5 catches most of what passes the others, and should. An intimation quotes that date to a
supplier, so a guess there becomes a false statement in an email.

Condition 3 exists because the register carries state programme approvals as federal instruments —
*"Virginia: Approval of State Coal Combustion Residuals Permit Program"*, *"Wyoming Regulatory
Program"*. Scoped to `US-FEDERAL` they reach every contractor in the country about a rule binding
one state, which is exactly what happened to a Nevada approval before the gate existed. A title is
a hint, not a finding, so it only ever *withholds* a document and suggests `--jurisdiction` to the
reviewer.

**This gate had a hole, and this guide wrongly said it did not.** The first version recognised only
the four states that had boundaries loaded, so a title naming Montana answered "no state", passed,
and could auto-promote at `US-FEDERAL` to every contractor in the country. The guide claimed any
other state "is withheld from automation"; it was not. The cause was one list doing two jobs:
*does the title name a place* needs only names, while *can a reviewer scope the rule to it* needs
geometry, and tying the first to the second made the guard exactly as weak as the boundary set.

They are separate now. The name list is complete — fifty states, DC and the five territories —
and matching works like this, each rule earned by a case that fails without it:

- **anywhere in the title**, not only the start: *"Air Plan Approval; Montana; Regional Haze"*;
- **longest name first, consuming what it matches**, which is what stops *West Virginia* also
  matching *Virginia* and *Washington, DC* also matching *Washington*;
- **case-insensitive**, because titles arrive in both Title Case and ALL CAPS;
- **a letter on either side is not a boundary**: *Virginia's* matches, *Washingtonian* does not;
- **postal codes only in the `, TX` form** (comma before, terminator after, upper case), since
  two-letter codes are otherwise ordinary words — *or*, *in*, *me*, *hi*, *ok*, *as*;
- **several states are all reported**, in order, because a rule naming two binds neither alone.

A title naming more than one state is withheld and the reviewer is told no single jurisdiction fits,
rather than being offered whichever was found first. Any match at all withholds; a false one costs
a reviewer a glance and a missed one costs a rule reaching the wrong country.

On the live queue this promotes about one rule in fourteen. The run reports a line for every
candidate either way, because *why was this not promoted* is asked far more often than the
opposite, and a run that reported only its successes would make the queue look arbitrary.

**The blast radius, stated plainly.** An auto-promoted policy makes matching contractors eligible
for policy notices, which the matcher queues. It does not send them — dispatch is still a command
somebody runs with their name on it, and the delivery gate (§3) still applies. So the worst case of
a wrong mapping is queued outreach a person sees before it goes, not email that has already gone.

Nothing is hidden afterwards: `--auto-list` shows what went through unattended, each policy
carrying the map version that chose its trades and the CFR parts that drove it. A policy promoted
by v1 stays attributable to v1 when v2 changes its mind.

**The text suggester is weak and is treated as such.** On the first real poll of 31 rules it fired
on exactly one document, and that hit was *"Mason District Hospital Heliport"* matching `masonry`.
It is stored for a reviewer to glance at and is read by nothing — neither promote path consults it.

### CFR triage

What *does* work is the citation. A CFR title and part is a structured statement of which body of
law a rule amends, and that is informative where prose is not. The same 31 rules triage to 14
worth a reviewer's time.

| Verdict | Meaning |
| --- | --- |
| `in_scope` | amends a body of law this platform's trades live under |
| `out_of_scope` | amends one they demonstrably do not — fisheries, airspace, telecom, banking |
| `unknown` | no citation, or a title the map does not cover |

**`unknown` never means ignore.** The queue hides only `out_of_scope`, and `--all` shows everything,
because a triage map is a judgement and a reviewer must be able to see past it. The asymmetry is
deliberate: a wrong `unknown` costs a glance, a wrong `out_of_scope` costs a rule that suppliers
needed to hear about.

Part ranges matter more than titles. The first poll called four Coast Guard safety zones in scope
purely because 33 CFR is "Navigable Waters" — so titles whose relevance is confined to part of them
now say which part: Corps permits are 33 CFR 320–332 while 165 closes a stretch of water, PHMSA
pipeline safety is 49 CFR 190–199, DOE appliance efficiency is 10 CFR 429–431, OSHA is 29 CFR 1900s.

### EU triage

All nine EU acts the first poll fetched landed in the review queue as `unknown`, because an EU act
carries no CFR citation for the triage above to read. The register does classify them, though, and
the classification is checked here rather than assumed.

**What was verified live (5 Nov 2026).** Listing every predicate on a real act showed the two that
matter: `cdm:resource_legal_is_about_concept_directory-code`, the *Directory of EU legislation in
force*, and `cdm:work_is_about_concept_eurovoc`, the EuroVoc descriptors. The Directory is a closed
scheme of 475 labelled codes in four levels (20 chapters such as `13 Industrial policy and internal
market`, then sections, subsections and below), the EU's own analogue of a CFR title.

**A first reading of the coverage was wrong, and the correction matters.** A count suggested directory
codes covered only 20 of 141 acts, which would have left most of the queue undecided. But 121 of the
141 were *corrigenda*, which inherit descriptors from the act they correct and are dropped before
triage. Of the real acts, every one has a directory code: **20 of 20** since September, **102 of 102**
since March, **187 of 187** since last November. So directory codes carry the verdict.

**EuroVoc is context, not logic.** Its descriptors are fine-grained and run to eight or ten per act,
which makes them good evidence for a reviewer ("customs regulations; export (EU)") and a poor basis for
a verdict — the same reason matching regulatory prose to trade names was abandoned. They appear in the
triage reason and are read by nothing else; a test asserts a relevant-sounding descriptor cannot rescue
an out-of-scope act, nor an irrelevant-sounding one sink an in-scope act.

| Verdict | Examples (from the register's own labels) |
| --- | --- |
| `in_scope` | customs rules and the Common Customs Tariff; commercial policy (anti-dumping, safeguards); transport infrastructure, inland transport, shipping; energy; industrial policy's sectoral operations (iron and steel, shipbuilding); metrology, electrical material, dangerous substances; trans-European networks; environment; working conditions |
| `out_of_scope` | agriculture, fisheries, air transport, taxation, competition, company law, justice and home affairs, culture and science; and, within the internal market, foodstuffs, medicinal products and cosmetics |
| `unknown` | everything not decided, including consumer protection, motor vehicles, social security, and chapter 18 |

Rules follow the CFR table's discipline. **Longest prefix wins**, which is how a section is cut from
its chapter: all of Energy is in scope except its statistics, and the internal market's approximation
of laws is decided product by product rather than as a block. An act is `in_scope` if *any* code is,
`out_of_scope` only if *every* code positively is, and `unknown` otherwise — including when it has no
code, so a missing classification keeps an act in the queue and is never read as irrelevance.
**Chapter 18 (Common Foreign and Security Policy) is deliberately `unknown`**: it carries the
restrictive-measures regulations, which are sanctions, which the screening engine exists for.

Every prefix in the table is checked against a capture of the full scheme, so a mistyped one fails a
test instead of silently never matching.

**What it did to the real queue (5 Nov 2026).** Twenty EU acts, all `unknown` before. After: **8 in
scope, 4 out of scope, 8 unknown.** The four hidden are the right ones — two food and plant-health
regulations, one on borders and immigration, one on fisheries. This is a smaller cut than "the queue
is noise" suggested, and honestly so: most of what the EU published that month *is* relevant (customs,
safety at work, the defence-industry package), and what remains `unknown` is unknown on purpose —
four food-additive and food-contact regulations under consumer protection, which this table does not
decide, and two sanctions regulations, which must stay visible. The gain is as much that the eight
in-scope acts now say *why* they matter, with the register's own labels and descriptors, as that four
disappeared.

Two imperfections are visible in the real data and left in rather than tuned away. A fish tariff
quota is `in_scope` because customs rules are decided by chapter, not by product; and `13.20.70
Other industrial sectors` is a catch-all, so the reason says so rather than claiming it matched steel.
Both err towards showing a reviewer something, which is the direction this design prefers.

**If the register cannot classify, the poll fails.** An empty answer would ingest every act as
`unknown` and report success, which is a quiet way to put the queue's noise back. Failing is louder,
and the scheduled run retries.

**EU acts stay manual-promote.** A CELEX number tells the CFR trade map nothing, and no EU-side map
has been built, so `auto_promote` is off for EUR-Lex and a test asserts it. Triage only decides what a
reviewer is shown.

Limits worth knowing: `npm run regulatory -- --poll --source=EU_EURLEX` reads the acts but does not
fetch classifications (that script predates this and was left unchanged), so use
`npm run jobs -- --run=regulatory-daily` for classified EU acts. And the table has been judged against
labels, not against rules reviewed by someone who works in EU product law; treat `out_of_scope` as a
reasoned default and revisit it when a reviewer disagrees.

### Provenance

A promoted policy carries `source_code`, `source_document_number`, `source_url`, `published_on`,
`retrieved_at` and the abstract as it read when retrieved. Registers correct documents after
publication, which is why the retrieved text is kept beside the link rather than only the link.

Re-polling refreshes a candidate nobody has looked at yet and leaves a decided one untouched — the
database refuses the update, so a poll cannot quietly reopen a review.

### Checking claims before sending

Pending supplier messages state facts (a rule's date, a quantity, "within N weeks"). `npm run research
-- --brief=<requirementId>` or the page `/requirements/<id>/brief` checks each against our records and,
on request (`--verify`), against the issuing register. Results: verified, conflict, stale, unverified,
could not check. The ledger (`claim_checks`) is append-only. The brief warns; it does not block
approval. Full scope and limits: `docs/CAPABILITIES.md`.

### Reading data, comparing options, learning

`npm run data -- --place=Rotterdam` (or `/data`) reads port data critically; `npm run finance -- --file=…`
compares sourcing options on one page; `npm run learn -- --readiness` and `--mistakes` track what has
been learned and from what. Scope and limits: `docs/CAPABILITIES.md`.

### Personalisation foundations

Records for company profiles, what was shown, what happened afterwards, and when a rule was first seen
(migrations 0030 to 0033), plus a safe-to-say channel that is built and switched off (0034). They collect;
nothing learns from them yet. See `docs/CAPABILITIES.md`, `docs/PEAS.md` and `docs/decisions/0001`.

---

## 10. What is not built

Stated plainly, because a guide that implies completeness is misleading.

- **The DNS records are not published.** The tooling to generate, verify and enforce them exists
  (§3) and the sender refuses without them, but publishing SPF, DKIM and DMARC is a change to the
  organisation's domain and not this system's to make. Until it happens, nothing can be sent
  through a real provider.
- **Sending is not scheduled, on purpose.** Polling and promotion run on a timer (§3, Scheduled
  jobs); sending is a command somebody runs. That is deliberate while the consent and bounce loops
  are young, and it means an approved intimation waits until a person runs it. The scheduler's only
  mail-related job is a report that sends nothing.
- **Nothing is deployed anywhere yet.** `docs/DEPLOYMENT.md` describes a one-server production stack;
  choosing a host and running it there is the operator's step.
- **Suppliers are never screened unless linked to a contractor.** The approval trigger refuses an
  intimation for a counterparty whose linked contractor has no current clear screening result, but a
  supplier with no such link is not screened at all. Approving one is a human judgement with no gate
  behind it — see §3.
- **No multi-server setup, managed secrets, off-site backups or alerting.** The production stack keeps
  secrets in one restricted file and backups on the same server.
- **Personas 1–3** (mobile alert feed, Kanban studio, API/webhook portal) are advertised on the
  landing page and do not exist.
- **Hazard zones and lane geometry are empty.** Lanes therefore report as `unassessed` — which the
  system is careful to distinguish from safe.
- **Register re-checks cover the Federal Register and EUR-Lex only.** Rules from other sources report
  `unverified`.
- **Two sources poll, one of them unattended.** The US Federal Register (with automatic promotion)
  and EUR-Lex, whose acts are triaged by directory code but always promoted by a person — no
  EU-side trade map exists. India and the US states publish nothing machine-readable, so rules from
  them are entered by hand and carry no provenance.
- **A state guard that reads titles can be wrong in both directions.** It withholds on any state
  named, so a rule that mentions a state without binding it (a national rule citing *"Washington"*
  as an example) is held for a person — safe, but a glance each time. It cannot see a state rule
  whose title does not name the state ("Regulatory Program" with the state only in the body). The
  boundaries exist for every state, so a reviewer can scope whatever the guard withholds.
- **State boundaries need `boundaries:load` run.** A database that has only had migrations holds
  coarse fixtures for a handful of places. The guard does not depend on this — it matches names —
  but a reviewer's `--jurisdiction=US-MT` is refused until the real boundary is loaded.
- **A released rule does not reach suppliers by itself.** Policy notices go to *contractors* by
  trade overlap. Connecting a rule to the *suppliers who could make what it requires* happens only
  when a person records a requirement and cites the policy by hand.
- **Trade mapping covers a deliberately narrow slice.** The CFR table (§9) promotes roughly one
  rule in fourteen unattended; everything else needs a person, and widening the table to raise that
  number would trade away the property that makes automation defensible.

---

## 11. Operational cautions

- **Docker Desktop closes with "The file cannot be accessed by the system" on a `.sock` file.** Stale
  socket files are left after an unclean shutdown. Quit every Docker process, rename the folder named
  in the error (seen: `%LOCALAPPDATA%\Docker\run` and `%LOCALAPPDATA%\docker-secrets-engine`),
  create it again empty, and start Docker Desktop. Renaming keeps the old files.
- **The compose `web` and worker containers run the image as last built.** After pulling or
  committing changes, `docker compose --profile app up -d --build`; until then new pages return 404.
- **`tests/meta/no-swallowed-errors.test.ts` fails any test that throws an error away.**
- **Re-seeding the demo writes synthetic vectors.** Run `npm run embeddings:reembed` afterwards or
  the matcher correctly finds nothing.
- **`tests/db/schema.integration.test.ts` hardcodes the migration list and the geography columns.**
  Every new migration must be added there.
- **The test suite drops the public schema**, and refuses to run against a database whose name does
  not contain `test`.
- **Nothing bills by accident.** `npm test` never reaches a paid API; CI sets no API keys, so a test
  that tries fails the build.
- **The Redis-backed tests are skipped unless `TEST_REDIS_URL` is set, and then need a database
  nothing else uses.** Use `TEST_REDIS_URL=redis://localhost:6379/3`. A container started before the
  compose file moved the app to database 1 still points at database 0, where it consumes the
  `signal-pipeline` queue and steals the tests' jobs: two tests then time out at 30 seconds while the
  code is fine. Check with `docker inspect <container> --format '{{range .Config.Env}}{{println .}}{{end}}' | grep REDIS_URL`;
  recreate stale ones with `docker compose --profile app up -d --force-recreate`. Never run two
  vitest processes at once either — they share and reset one Postgres database.
