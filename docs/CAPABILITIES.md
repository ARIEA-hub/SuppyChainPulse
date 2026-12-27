# Capabilities: what is built, what is pending, and the boundary

Scope rule: **supply-chain topics only**, for the companies that use SupplyChainPulse. The topics are
regulatory requirements and rule sources, trade and port flows, landed cost / inventory / working
capital, and supplier capability. Nothing here tries to be a general research, data or finance
product. Breadth comes later, only where use shows a need.

## The three tracks

### Research (tranche 1: built)

| Skill | State | Where |
|---|---|---|
| Fact-check claims | **Built** | `lib/research/claims.ts`: every claim in a pending supplier message is read back out of its text and checked against our records (database layer) and the issuing register (register layer). |
| Evaluate source credibility | **Built** | `lib/research/credibility.ts`: a six-question checklist, not a score. Track record is read from the claim ledger, so a source that keeps being corrected rates itself down. |
| Find and synthesise sources | **Built (narrow)** | `lib/research/search.ts` full-text search over collected rules; `lib/research/brief.ts` one-page brief. Deterministic: no generated prose. |
| Literature review, interviews | Out of scope | Not a supply-chain-topic problem for this product. |

Approval is now gated on this (migration 0029): `decideIntimation` refuses to approve while a
database-layer claim in that draft is a **conflict**, computed live inside the approving transaction.
Stale, unverified and could-not-check do not block, and no register is contacted. An approver can
override only with a written reason, recorded in `approval_overrides` (who, when, why, which claim) and
also stored as the approval's reason, so it counts as a label. Withholding is never blocked.

Tools: `npm run research -- --brief=<id> | --verify=<id> | --sources | --search="…"`, and the page
`/requirements/<id>/brief`. Only `--verify` (and its button) calls a government service or writes.

Known limits, stated plainly:

- Checked live on 2026-12-04: both stored Federal Register documents came back verified (title,
  publication date, effective date), EUR-Lex returned Regulation (EU) 2023/956, and an invented number
  was "not found" at each register.
- For EU acts the date we store is the act's own **document date**, not the Official Journal
  publication date. If the entered date finds nothing, the check also looks at the 60 days before it
  and shows the register's date, so a publication date typed by hand shows as a date difference, not
  as "not found" (checked live on the act above).
- Register re-check exists for the Federal Register and EUR-Lex only. Indian and US-state sources are
  entered by hand and report `unverified`, not `verified`.
- Credibility needs 5 re-checks before "track record" says anything. Until then it says "no evidence".
- Brief results from the register are shown with their age; after 7 days the brief says to re-run.
- "Credible is not correct." A rating never turns an unchecked claim into a verified one.

### Data (built)

Public port-flow data first (IMF PortWatch, already loaded): `lib/data/`. `npm run data -- --place=Rotterdam`
or the page `/data?q=Rotterdam`. Read-only.

| Skill | How |
|---|---|
| Clean and describe quality | `quality.ts` reports gaps, empty days, extreme days, zero runs and age. It describes problems and never repairs them: nothing is filled or clipped. |
| Statistics and trend | `stats.ts`: complete-week totals, rank-based trend (Mann-Kendall, Theil-Sen), gap-aware. Says "no clear trend" when that is the answer. |
| Visualise | `charts.ts`: plain SVG, line breaks at a gap, axis starts at zero, escapes all text. |
| Key findings | `analysis.ts`: sentences built from computed numbers. Never states a cause. |
| Question misleading data | Five questions asked of every series: is it all there, is the latest stretch final (PortWatch revises), is the trend a few weeks, could the season explain it (under two years cannot rule it out), is the move bigger than usual. |

A real catch: the development database has a 104-day hole in Rotterdam from 2026-06-08 and stops 34 days
ago. The report rates it "not reliable" and declines to compare recent weeks.

Data tiers: (1) public data, applicable to most users; (2) usage data, recorded with reasons;
(3) our own dataset, compiled gradually from (2), never from the system's own outputs. Only
**human-labelled decisions with a reason** feed personalisation, because a model trained on its own
predictions learns its own errors with growing confidence.

### Business / finance (built, supply-chain only)

`lib/finance/`, composed on the existing `landedCost`, `safetyStock` and `workingCapital`. Nothing is
recomputed beside them. `npm run finance -- --file=decision.json`.

| Skill | How |
|---|---|
| Landed cost, working capital | Already in `lib/procurement` (duty on CIF, recoverable tax out of cost, cash conversion cycle). |
| Compare options | `options.ts`: effective unit cost = landed + safety-stock carry for lead-time variability - financing value of payment terms. |
| Sensitivity / profit drivers | One-at-a-time swing on price, exchange rate, freight, duty, lead time, lead-time variability, largest first. |
| Decision support | Break-even for the runner-up: how far its duty, price or freight must move to win. A close call is named close. |
| Budget | Cash timeline: when cash leaves and returns, and the peak cash tied up. |
| One-page breakdown | `decision.ts`: deterministic markdown, every assumption listed. |

Not built (outside the supply-chain boundary): general accounting, close, audit, journal entries.

## Learning from mistakes: reason, countermeasure, guard

Learning means recording *why* it happened and putting something in the way of a repeat, not just
fixing the instance. Real mistakes from this project:

| Mistake | Reason | Countermeasure | Guard |
|---|---|---|---|
| A blocked DNS lookup reported a domain as having no SPF record | "Could not ask" was folded into "answered: none" | Separate `unchecked` / `could_not_check` outcomes everywhere | Tests that an unreachable register is never "not found" or "verified" |
| State-name matching over-reached (substring hits) | Matching on fragments, not whole names | Name every state, scope every state | State guard tests |
| "Within 23 weeks" went wrong once approved weeks later | Relative wording computed at drafting time | `stale` status detects it before sending | `claims.test.ts` stale case; root-cause fix made: drafts now quote "by YYYY-MM-DD", which does not age. Old drafts are still read and still report stale |
| Two Redis tests timed out | Stale containers on the same Redis db | Test Redis db 3 | Documented in GUIDE §11 |
| Regex mangled by shell heredocs | Tool layer rewrites backslashes | Write code with the file tools; scan for control characters | Noted in project memory |
| An EU rule entered with its Official Journal date came back "not found" | The register matches the act's own document date, which is earlier | Look 60 days back and report the register's own date; "not found" only after both queries are empty | `tests/research/claims.test.ts` |
| Pages could be read by anyone who reached the server | Each page treated "no session" as read-only, fine on a laptop, wrong on a network | One gate in front of every route when `REQUIRE_SIGN_IN=1`, listing what is open | `tests/auth/gate.test.ts` |
| After sign-in behind the HTTPS proxy, the browser was sent to `0.0.0.0:3000` | Redirects are built from the listen address | The proxy rewrites them to relative paths (`deploy/Caddyfile`) | None yet (found by running the stack); entry left open |
| The worker could not write its outbox in the production image | Ownership was set to a user name that does not exist; nobody wrote from the image as the worker | Outbox created and owned by the worker, with a persistent volume | `tests/deploy/image-config.test.ts` |
| Database tests were pushed unrun and CI failed | Docker was unreachable from that session and the push was not held | Run the full suite locally before every push | CI (`.github/workflows/ci.yml`) |
| A complaint about an already-suppressed address was not counted | The suppression list keeps only the first reason and the rate read from it | Append-only `feedback_events`; the rate counts both sources once per address (migration 0035) | `tests/operations/health.integration.test.ts` |
| A contractor could be cleared against the old sanctions list yet stamped after a refresh | The current snapshots were read and the result written at different moments, unlocked | Screening takes a share lock on the current snapshots in a transaction | `tests/compliance/sanctions.integration.test.ts` |

## The learning loop (built: collection and readiness; personalisation deliberately not yet)

`npm run learn -- --mistakes | --record | --guard=<id> --test=<…> | --readiness`, migration 0027.

- **Mistake log** (`mistake_log`): each entry needs a reason, a countermeasure and a guard. No guard
  means it shows as *open*; closing it means naming the test or check. Never deleted; a closed entry
  is final. This session's own mistakes are in it, one still shown open. Its guard now exists
  (`tests/meta/no-swallowed-errors.test.ts`); the entry is left as it is until you close it.
- **Label rule** (`human_decisions` view): only a decision a person made, **with a written reason**,
  is a label. The system's automatic promotions are not. This stops personalisation being trained on
  its own output.
- **Readiness** says how much labelled data exists against the 50 per outcome needed before a personal
  prior is worth estimating. Today there are 4 human decisions, only 1 of them with a written reason, so the answer is "not yet", stated plainly.

Finding from real data: approving an intimation recorded no reason (only withholding did), so
"approved" could never gather labels. Fixed in migration 0028: approval now takes an optional written
reason, and the view reads it. Existing approvals stay without a reason and are not labels. Dismissing
a candidate already requires a reason, so those are good labels.

## Personalisation foundations (built: collection only; nothing reads it yet)

Per ADR 0001 (accepted) and `docs/PEAS.md`. The primary user is the estimator or procurement lead at an
owner-operated industrial or trades business. Build or outsource is your choice per part:
`docs/PROVIDERS.md`.

| Record | Migration | What it holds | Rules made structural |
|---|---|---|---|
| Company profiles | 0030 | what a company says about itself, in categories, with the purpose it was collected for | versioned; no purpose, no profile; erasable (business data about named parties) |
| Exposure log | 0031 | what a reviewer was shown, in what position, ranked by what, with selection probability | append-only; position derived from the list, never typed in; written by the candidate queue (`--pending`) and a requirement's supplier list (signed-in profiles) |
| Outcome events | 0032 | what happened after: replies, supplier actions, company results, relevance verdicts | missing means unknown, never no; no platform credit without the company's confirmation; a relevance verdict is a label only with a reason, via the same `human_decisions` view |
| First-seen time | 0033 | when a rule candidate was first written | set once, never moved by a re-poll, never back-filled; latency view |
| Safe to say | 0034 | coarse reports that something looked wrong; no free text, no name by default, a date not a time | **built, switched off** until legally reviewed: `docs/SAFE_TO_SAY.md` |

Nothing reads the exposure log yet. If a row cannot be written, a warning is logged and the review
carries on. `npm run regulatory -- --pending --by="<you>"` records who saw the queue; without `--by`
the viewer is "cli".

## Deployment (built and tried on one machine; not deployed anywhere)

`docs/DEPLOYMENT.md`: a one-server production stack (`docker-compose.prod.yml`) with HTTPS as the only
exposed service, a preflight check that refuses weak settings, sign-in required to read any page
(`REQUIRE_SIGN_IN=1`), and daily database backups with a staleness health check and a restore script.
Not covered: off-site backup copies, alerting, managed secrets, more than one server.

## Decisions waiting on you

- A server and host name to deploy to, where off-site backup copies go, and a monitoring service.

- Start personalising once enough reasoned human decisions exist (not before; 4 decisions, 1 with a reason today)?
- Provider choices still open (email, hosting, monitoring, off-site backups): `docs/PROVIDERS.md`.
- A lawyer's review of the safe-to-say channel, then switching it on (`SAFE_TO_SAY_ENABLED=1`).
- Whether to use UN Comtrade data. The UN replied (2026-12-02) that our use, as described, needs no premium subscription or re-dissemination licence; scope and unanswered points: `docs/PERSONALISATION_SOURCES.md` section 10.
