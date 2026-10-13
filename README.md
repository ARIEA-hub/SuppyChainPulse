# SupplyChainPulse

Macro capital signals in, matched local contractors out. Phase 1 delivers the foundation: Next.js scaffold,
PostgreSQL + PostGIS + pgvector schema, and the privacy-gated spatial matching pipeline.

## Quick start

```bash
cp .env.example .env
npm install
docker compose up -d          # Postgres (PostGIS + pgvector) and Redis
npm run db:migrate            # applies db/migrations/*.sql
npm run seed:demo             # optional: trade corridor, policies, public + confidential signals
npm run dev                   # Next.js app on :3000 — dashboard at /command
npm run worker:signal-pipeline   # BullMQ matching worker (separate terminal)
npm run worker:signal-ingestion  # BullMQ ingestion worker: normalise -> embed -> store (needs OPENAI_API_KEY)
```

`docker compose up -d` also starts the Python routing service on :8000 (`/docs` for OpenAPI).

Run one signal without Redis: `npm run pipeline:run -- <signal-uuid>`
Queue one for the worker: `npm run pipeline:enqueue -- <signal-uuid>`

Outreach copy needs Anthropic credentials (`ANTHROPIC_API_KEY`, or `ant auth login`). Without them the pipeline
still matches and persists; copy generation fails per contractor and the job retries with backoff.

## Layout

| Path | Purpose |
| --- | --- |
| `app/`, `components/ui/` | Next.js App Router UI, shadcn/ui primitives |
| `db/migrations/` | Immutable, numbered SQL migrations |
| `lib/db/` | pg pool, migration runner (advisory-locked, checksummed) |
| `lib/pipeline/` | `matcher.ts` (disclosure gate + PostGIS/pgvector matcher), `masking.ts`, `copy.ts`, `config.ts`, `normalizer.ts` (trade vocabulary), `calibration.ts` (threshold F1 sweep) |
| `lib/ingestion/`, `lib/embeddings/` | Signal ingestion (normalise, embed, persist) and the composite embedder |
| `lib/outreach/` | Commercial-email compliance: footer, suppression list, unsubscribe tokens and endpoint, consent records |
| `lib/geo/` | Shapefile reader and the official-boundary loader (`npm run boundaries:load`) |
| `lib/dashboard/`, `app/command/` | Persona 4 command dashboard; redaction happens in the query layer |
| `lib/routing/` | Typed client for the Python routing service |
| `services/routing/` | Python route-arbitrage, hedging and risk microservice (own README) |
| `lib/queue/` | BullMQ queue definition and job handler (error classification) |
| `workers/` | Process entry points (`signal-pipeline.worker.ts`) |
| `scripts/` | `migrate`, `run-pipeline`, `enqueue-signal`, `load-boundaries` CLIs |
| `tests/` | Vitest unit + integration suites |

## Testing

```bash
npm test                        # unit tests only (integration suites skip without a test DB)
docker compose exec postgres psql -U postgres -c "CREATE DATABASE supplychainpulse_test"
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/supplychainpulse_test \
TEST_REDIS_URL=redis://localhost:6379 npm test
```

The integration suites **drop the `public` schema**; they refuse to run unless the database name contains `test`.

## Matching rules (spec §3.1, §7.1)

* Radius: 100 miles = 160,934 m, `ST_DWithin` on `GEOGRAPHY(POINT, 4326)` (index-assisted by GiST).
* Cosine ≥ 0.82 → `high_priority` (copy generated, `outreach_queued`) **unless held for verification, below**;
  0.78 ≤ score < 0.82 → `secondary_niche` (stored as `detected`, awaiting LLM verification); below
  `VECTOR_MATCH_THRESHOLD` (0.78) → dropped. The same floor applies to regulatory notices.
* pgvector stores float4, so a vector built at exactly 0.82 reads back as 0.8199999928. Thresholds are compared
  with a 1e-6 tolerance (`SIMILARITY_TOLERANCE`), in SQL and in TypeScript alike.
* **0.78 belongs to one embedding model and composition.** Changing the model or `EMBEDDING_CANONICAL_WEIGHT`
  shifts the score distribution, so the threshold must be re-derived — see below.

### Validating the threshold (and what it costs)

`lib/pipeline/golden-trade-pairs.ts` holds the labelled dataset: needs paired with capabilities and a human
judgement. Its negatives are mostly *hard* — same industry, often the same NAICS code, separated by
specialisation or setting — because easy negatives separate under any threshold and prove nothing. The
`assumedScore` on each pair is a placeholder for the gate tests, **not** model output.

```bash
npm run embeddings:preflight               # what a live run would do and cost; calls nothing
npm run embeddings:reembed -- --dry-run    # stale rows, with the same cost estimate
npm run embeddings:reembed                 # brings every vector into the active space (spends)
npm run embeddings:calibrate               # cost estimate only; still spends nothing
npm run embeddings:calibrate -- --run      # embeds the golden set and decides (spends)
npm run embeddings:calibrate -- --fake     # offline smoke test with the synthetic provider
```

The calibration run prints precision, recall and F1 at the configured threshold beside the F1-optimal one,
the optimal band, the metrics on hard pairs alone, and the highest negative / lowest positive that bracket
the cutoff. It writes a JSON report to `data/calibration/` and exits non-zero when the configured value is
more than `--tolerance` (default 0.05) F1 below the optimum, naming the value to switch to.

Order matters: calibrate **after** re-embedding, or the scores come from a space the matcher does not use.

Cost estimates come from a character heuristic, not the model's tokeniser (`lib/embeddings/estimate.ts`),
and are quoted as upper bounds at the published rate of $0.02 per 1M tokens for `text-embedding-3-small`
(developers.openai.com/api/docs/pricing, checked 2026-09-24).

### Holding high scores for verification (migration 0012)

A high score is not proof. The 13 Oct 2026 calibration, run on real `text-embedding-3-small` vectors, found
the embedding's blind spot: the three worst false positives scored **above** the 0.82 dispatch threshold.

| Golden pair | Score | Need vs capability |
| --- | --- | --- |
| `tn-autobody` | 0.9422 | on-site structural welding vs automotive body shop welding |
| `tn-residential-hvac` | 0.9401 | data hall HVAC vs residential heat-pump installs |
| `tn-residential-roof` | 0.9352 | 200,000 sq ft warehouse re-roof vs residential shingle roofing |

The highest negative in the set (0.9422) outranks most true positives and the lowest true positive scored
0.4484, so the classes overlap across nearly the whole range. **No threshold fixes this** — raising the cutoff
deletes real matches long before it reaches these three. The trade words are identical; only the *setting*
differs, and the contractor states it in their own words.

So the setting is what gets tested. `verification_risk_markers` holds the residential, consumer and
automotive phrases (seeded from the failures above), `capability_risk_marker()` looks for them in
`contractors.capabilities_summary`, and a high-priority match to a marked contractor is **held**:

* it stays `detected` with `held_for_verification` and the marker that held it recorded;
* **no copy is generated**, so a false positive costs nothing — holding happens before the outreach call;
* the verification worker claims it (held matches first), and a `qualified` verdict releases it to the normal
  outreach path on the next matcher run. `not_qualified`, `uncertain` and no verdict at all keep the hold,
  the same fail-closed shape as consent and screening;
* two database constraints make a held match unqueueable regardless of application code.

Holding never rewrites `match_tier`: the tier records what the row scored, and the hold is a separate fact
about whether it may be acted on. Add a marker with an `INSERT` — no deploy, and every hold stays explainable:

```sql
INSERT INTO verification_risk_markers (marker, setting, reason, added_by)
VALUES ('pressure washing', 'consumer', 'Observed false positive against industrial surface prep', 'Amit');
```

Operator view: `SELECT * FROM matches_awaiting_verification;`

**Nothing bills by accident.** `npm test` never reaches the API: vitest does not load `.env`, and the live
layer of `tests/pipeline/threshold.integration.test.ts` additionally requires `LIVE_EMBEDDING_TESTS=1`, so a
key exported in a shell cannot make a test suite spend money. `--dry-run` and the preflight call nothing, and
`embeddings:calibrate` without `--run` only prices the work.

## Trade vocabulary normalisation

Ingestion runs unstructured text ("need sparkies and dirt work") through `lib/pipeline/normalizer.ts` before
anything is embedded. The raw text is kept verbatim in `raw_signal_text`; canonical NAICS codes and platform
trade slugs go into `canonical_naics` / `standardized_category`, and `required_trades` is set from the slugs so
the matcher compares like with like. Ambiguous slang ("mud": concrete or drywall?) is flagged for review, never
guessed, and a signal naming no recognisable trade is rejected rather than stored unmatched.

Embeddings are a weighted composite, `unit(w · e_canonical + (1 − w) · e_raw)` with `w = 0.7` (must exceed 0.5).
Signals, contractors and policies are all embedded this way; policies too, because notices are ranked by
contractor-to-policy similarity.

**The vocabulary is enforced in the database** (migration 0005). `trade_categories` mirrors `TRADE_CATEGORIES`
(a test keeps them identical) and triggers reject non-canonical values in `required_trades`, `primary_trade`,
`secondary_trades`, `standardized_category` and `regulatory_policies.affected_trades`. `canonical_naics` is
derived from the trades on every write. Policies written through `upsertPolicy` (`lib/ingestion/policies.ts`)
are canonicalised first, so `affected_trades && required_trades` compares like with like.

**Every vector records its embedding space** (`embedding_model`, `embedding_canonical_weight`, `embedded_at`). A
vector written without that provenance — seed data, legacy rows, a direct `UPDATE` — is marked stale.

**The matcher only compares vectors from the active space** (`EMBEDDING_MODEL` + `EMBEDDING_CANONICAL_WEIGHT`).
Contractors and policies outside it are skipped, not scored, and reported (`staleContractorsSkipped`,
`stalePoliciesSkipped`, plus a warning naming the fix). A signal outside it is refused with a retryable
`SignalNotReadyError`. Nothing stale is ever scored against a current vector; it simply waits for the runner.
The demo seed stamps its synthetic vectors with their own space, `synthetic-demo`, so to run the demo pipeline:
`EMBEDDING_MODEL=synthetic-demo npm run pipeline:run -- <signal-id>`.

```bash
npm run embeddings:reembed -- --dry-run   # what is stale; no API calls
npm run embeddings:reembed                # bring every table into the current space (needs OPENAI_API_KEY)
```

The runner is idempotent and resumable (interrupt it and re-run), stops calling the API at the first provider
error, and exits non-zero unless the space ends uniform. Re-embed **before** calibrating the match threshold, or
calibration compares vectors from different spaces.

Upgrading a database that holds colloquial trade values: migration 0005 maps mechanical variants itself and
refuses to apply, naming each unmapped value, otherwise. Run `npm run trades:normalize` (full lexicon; `--dry-run`
to preview), resolve whatever it still reports, then `npm run db:migrate`.

## Jurisdictions

`jurisdiction_boundaries` holds `GEOGRAPHY(MultiPolygon, 4326)` outlines. `contractors.jurisdiction` is
**derived** by trigger as the most specific boundary containing the contractor, and is `NOT NULL`: a contractor
outside every loaded boundary cannot be written, and a boundary change that would orphan one is rolled back.
Policies must name a jurisdiction that has a boundary (foreign key).

Policy notices are scoped by **spatial containment in the policy's boundary**, not by comparing jurisdiction
strings — jurisdictions nest, so a county contractor must still receive a federal policy.

Migration 0003 seeds coarse `reference_fixture` outlines so the suite can run offline. They are not fit for
use: the fixture United States is a rectangle over the lower 48, which accepts contractors in Windsor,
Tijuana and Mexicali and rejects Alaska, Hawaii and Puerto Rico. Replace them:

```bash
npm run boundaries:load -- --dry-run   # download, report areas and who would be reassigned, roll back
npm run boundaries:load                # apply in one transaction
```

The loader (`lib/geo/boundaries.ts`) downloads **Census TIGER/Line 2024** (US states and counties, NAD83)
and **ABS ASGS Edition 3** (Australian states, GDA2020) into `data/boundaries/`, checks each archive's `.prj`
declares the expected datum, refuses a selection that matches an unexpected number of records, and records
the source URL and the archive's SHA-256 in `source_detail`. Rings become polygons via `ST_BuildArea`, so
holes and islands survive; geometry is transformed to 4326 and densified with `ST_Segmentize(geom, 0.1)` so
geodesic edges track the source outline. Add a corridor by adding one entry to `BOUNDARY_TARGETS`.

TIGER/Line legal boundaries are used rather than the generalised cartographic files, which are clipped to
the shoreline and can move a contractor across a line. Nothing is simplified, for the same reason: simplifying
a state and its counties independently opens slivers where a contractor is in the county but not the state.
The cost is resolution time — the national outline is ~100k vertices, so a contractor insert takes ~0.35 s.
Bulk onboarding of tens of thousands of contractors would want `ST_Subdivide`d lookup geometry.

If a loaded boundary would orphan an existing contractor, the whole load is rolled back and names it. That is
how the demo's "Lake Erie Remediation" was found sitting in Canadian waters of Lake Erie.

## Outreach compliance (before any live dispatch)

No email sender exists yet. What does exist is everything a sender must not be able to bypass:

- **Footer, written by code and not the model** (`lib/outreach/compliance.ts`): advertisement notice, sender
  legal name, physical postal address and a one-click unsubscribe link. Configure
  `OUTREACH_SENDER_LEGAL_NAME`, `OUTREACH_SENDER_POSTAL_ADDRESS` and `OUTREACH_PUBLIC_BASE_URL`. **Without
  them nothing is ever queued and no copy is generated** — matches stay `detected`.
- **Unsubscribe** at `/unsubscribe` (a single page, one button, no login) and `/api/unsubscribe`, which also
  serves RFC 8058 one-click POSTs. Attach `listUnsubscribeHeaders()` to every message. A GET never
  unsubscribes, because link scanners issue GETs. Tokens are per address and never expire.
- **Suppression list** (`email_suppressions`): suppressed addresses are excluded from matching before copy is
  generated, and migration 0006 makes the invariants unbreakable — no queued or sent row for a suppressed
  address, every queued row carrying a token issued for the recipient's *current* address and embedded in its
  copy, suppression instantly withdrawing pending rows (status `suppressed`), an address change sending
  queued rows back for re-composition, and opt-outs that cannot be deleted.

This covers CAN-SPAM's opt-out, address and advertisement-identification duties (15 U.S.C. 7704; 16 CFR 316),
CASL's unsubscribe and sender-identification duties, and the Australian Spam Act's unsubscribe facility.

### Prior consent, where the law requires it (migration 0007)

CAN-SPAM lets a US sender mail first and stop on request. Canada and Australia do not: a commercial
electronic message needs consent **before** the first send (CASL s. 6(1)(a) with s. 10(9)-(10); Spam Act 2003
s. 16 with Schedule 2). `consent_required_countries` lists the countries where that applies — `CAN` and `AUS`
are seeded, the US deliberately is not — and a recipient's country comes from their jurisdiction boundary,
which is derived from their own location and cannot be set by hand.

`consent_records` stores one row per address: the `basis` (express, conspicuous publication, disclosure,
existing business relationship, inquiry), its `source`, the `evidence` a regulator would be shown, and its
expiry. CASL time-limits two bases — 2 years from the transaction, 6 months from an inquiry (s. 10(10)) —
so `recordConsent` computes those from the date the consent actually arose, and the database refuses a
time-limited basis with no expiry, or any consent with no evidence.

The matcher skips contractors with no consent on file before any copy is generated and reports them as
`consentBlocked`; the trigger from 0006 refuses to queue or send to them regardless of the code path. An
unsubscribe withdraws consent as well as suppressing the address, so deleting a suppression row could never
revive consent the recipient had withdrawn.

### Bounce and complaint feedback

`POST /api/outreach/feedback/<ses|postmark|resend>` turns provider webhooks into suppression entries.
Payload shapes follow each provider's documentation; parsers live in `lib/outreach/feedback.ts`.

**Only permanent failures suppress.** A transient bounce (mailbox full, greylisting, message too large) says
nothing about whether the address is real, so those events are parsed, counted and ignored. Complaints always
suppress. Everything lands in `email_suppressions`, which withdraws consent and pulls back queued outreach.

Authentication, because a forged event suppresses a real contractor:

- `OUTREACH_WEBHOOK_SECRET` is required on every request (`x-webhook-secret` header or `?secret=`), compared
  in constant time. **Unset means the endpoint is disabled (503), not open.**
- `OUTREACH_WEBHOOK_SIGNING_SECRET` (Resend/Svix) additionally verifies the HMAC signature over
  `<svix-id>.<svix-timestamp>.<body>`, with a five-minute replay window.
- **SNS message-signature verification is NOT implemented.** Before pointing SES here, either add it or
  terminate SNS somewhere that verifies it; until then the shared secret is the only gate. An SNS
  `SubscriptionConfirmation` is acknowledged and logged but never fetched — following an attacker-supplied
  URL from an unauthenticated request would be server-side request forgery.

**Still unbuilt:** sending-domain authentication (SPF, DKIM, DMARC) and the sender itself.

## Asymmetric Signal Masking

A signal with `project_visibility_state = false` is no longer halted outright. It fans out along two
paths, neither of which discloses the project:

1. **Targeted routing** — matched only to contractors marked `is_verified`, with the project's name,
   description, exact location and exact budget suppressed. Outreach refers to a *Confidential
   Regional Asset*, quotes a budget band, and gives proximity relative to the recipient.
2. **Macro compliance** — regulatory notices (BABA, EPA) carrying no project reference at all,
   scoped to the **policy's jurisdiction**, not the project's radius. Radius-scoping these would leak
   the location through the recipient set, so it is deliberately avoided. A contractor reached by
   path 1 is excluded from path 2 for the same signal.

Redaction is structural: the masked payload type has no field for the project title or coordinates,
so a leak cannot be introduced by forgetting a prompt instruction. Three backstops sit behind it —
a row-locked re-check at commit, a trigger rejecting any `full` disclosure row for a confidential
signal, and a trigger rejecting outreach copy that contains the confidential title.

`is_verified` defaults to **false**, so a fresh deployment routes confidential work to nobody until
a contractor is affirmatively vetted. `CONFIDENTIAL_DISCLOSURE_MODE=halt` restores the previous
total-halt behaviour as an operational kill switch.

## Governance

**Amit is the designated platform operator and calibration approver.** This is recorded here because two of
the system's gates are deliberately not automatic, and both require a named person:

| Decision | Who | Why it is not automated |
| --- | --- | --- |
| Approving or rejecting a threshold calibration | **Amit** | Promoting a calibration changes who the system contacts. `approve_calibration` refuses an unnamed approver, and the ledger records who decided and when. |
| Clearing a denied-party screening review | **Amit**, or a named risk reviewer | Sanctions are strict liability. `recordManualScreening` refuses a decision without both a named decider and a written reason. |
| Entering or withdrawing a hazard zone | **Amit**, or a named operator | Boundaries are transcribed from PDF circulars by hand; `entered_by` and `source_reference` are required so every zone cites a checkable source. |

Use a consistent identity string so the audit trail joins up:

```bash
npm run calibrations -- --approve=<id> --by="Amit" --note="validated on live embeddings"
npm run compliance:screen -- --clear=<contractor-id> --by="Amit" --note="different firm; registration does not match"
```

The current calibration awaiting that decision is `1fc96902-063e-4a40-9dcd-133b0520278b` (F1 0.881 at 0.78,
verdict KEEP, recorded 13 Oct 2026).
