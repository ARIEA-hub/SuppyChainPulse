# Running Google Antigravity on SupplyChainPulse

Prompts for a second agent, one per job. Paste **the ground rules first**, then one job prompt.
Run one job at a time.

## Before you start (once)

1. Work on a clean copy, never on the original folder. A clone holds committed files only, so `.env`,
   `docs/dev-credentials.local.md` and `.env.production` are left behind.

```powershell
git clone C:\Users\A\Desktop\SupplyChainPulse C:\Users\A\Desktop\SupplyChainPulse-antigravity
```

```powershell
cd C:\Users\A\Desktop\SupplyChainPulse-antigravity; npm ci
```

2. Give it its own test database. The tests wipe whatever database they are pointed at. With Docker
   running, from the original folder:

```powershell
docker compose exec -T postgres createdb -U postgres supplychainpulse_test_ag
```

3. Check what Antigravity stores or learns from your code before you share it. This file does not
   vouch for its terms.

## Ground rules (paste before every job)

```text
You are working on a copy of SupplyChainPulse (Next.js 16, PostgreSQL with PostGIS and pgvector,
Redis and BullMQ, a Python FastAPI routing service). Read AGENTS.md, docs/GUIDE.md and
docs/CAPABILITIES.md first. This Next.js version differs from older ones: read the relevant guide in
node_modules/next/dist/docs/ before writing Next.js code.

Rules:
1. Do not modify, overwrite or delete existing architecture, file layouts, schema definitions or test
   configurations without my written permission. Add new files. A schema change is a new migration,
   never an edit to an applied one, plus its line in tests/db/schema.integration.test.ts.
2. First report what you found and the files you propose to add or change. Wait for my yes.
3. Work on a new branch. Do not push, merge, publish, deploy, send email or messages, or change DNS.
4. Do not create or ask for .env files, credentials or API keys. Do not call paid APIs.
5. Tests: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/supplychainpulse_test_ag
   TEST_REDIS_URL=redis://localhost:6379/4. Use no other database. Never run two test runs at once.
6. Never invent data. Where data is missing say "unknown" or "not enough data"; missing never means
   no. Every number you report must name the query or file it came from.
7. Only a decision a person made with a written reason counts as a training label. Never train or
   tune on the system's own outputs.
8. Treat supplier, company and operator details as private. Mask statutory identifiers.
9. Suggest only lawful options. Be polite and factual about anything that looks wrong.
10. Finish by saying what changed, what you verified and how, what you could not verify, and what is
    left.
```

## Job prompts

What this project holds: official rules and their review queue, supplier capabilities and drafted
messages, public port-flow data, landed-cost and inventory calculations, and the learning records.
It has **no sales territories, accounts or revenue data**, so the territory jobs below are restated
in terms of ports, jurisdictions and supplier capacity.

### 1. Unified business intelligence

```text
Propose one read-only reporting page, with tabs, covering: the rule review queue and how long items
wait; requirements and supply options by verdict; drafted, approved, withheld and sent messages;
port-flow quality and trend (reuse lib/data); silent-failure health (reuse lib/operations/health.ts).
Reuse existing functions; recompute nothing beside them. Show data age on every figure and flag
anomalies with the rule used to flag them. Add it under new files only. For each figure give the SQL
or function behind it and a test that checks it against seeded rows.
```

### 2. Territory and capacity modelling

```text
Build a command-line what-if tool (new files under lib/ and scripts/) answering: for a set of
requirements, which jurisdictions and supplier capacities cover them, and what changes if a supplier
drops out, capacity falls, or lead times stretch. Use lib/suppliers, lib/procurement and lib/finance.
State every assumption in the output. Report gaps as gaps. No writes to the database.
```

### 3. Operational pipeline diagnostics

```text
Audit the path from rule polling to candidate queue, promotion, matching, drafting, approval and
sending (workers/, lib/jobs, lib/regulatory, lib/pipeline, lib/suppliers). Find where items can stall,
be filtered out silently, or be processed twice. For each finding give file and line, a failing test
that reproduces it, and the smallest fix. Do not apply fixes until I say yes.
```

### 4. Scheduled operations and anomaly checks

```text
Design a daily audit that detects upstream data drift: sources that stopped returning new items,
sudden changes in volume or fields, holes in port data, and register checks that fail repeatedly.
Check what workers/scheduler.worker.ts and lib/operations/health.ts already cover and add only what
is missing, as new health checks. It may report; it must not alert anyone outside this system or
send anything. Include thresholds, why each was chosen, and tests for false alarms.
```

### 5. Interactive dashboards and simulation

```text
Add a simulation view for one purchase decision: change price, exchange rate, freight, duty, lead
time and its variability, and show landed cost, cash tied up and which option wins. Use
lib/finance and lib/procurement only. Check the numbers on screen against the command
`npm run finance -- --file=...` for the same inputs, and show that comparison.
```

### 6. Metric-to-query forensics

```text
For every number shown on /operations, /command, /data and /requirements, trace it to its SQL and
service logic. Produce a table: number, page, query, filters, known traps. Look especially for date
and time zone errors, double counting after joins, and limits that silently truncate. Prove each
problem with a test. Report only; no fixes without my yes.
```

### 7. Reporting reconciliation

```text
Check that figures that should agree do agree across pages, command-line tools and health checks (for
example queue sizes, message counts by status, decisions with and without reasons). List every
disagreement with both queries and which one is right.
```

### 8. Sync, pagination and concurrency bugs

```text
Review every poller and loader (lib/regulatory, lib/trade, lib/compliance, lib/outreach/feedback) for
pagination gaps, off-by-one date windows, non-idempotent retries and race conditions between
processes. Reproduce each with a test using a fake fetcher; do not call live services.
```

### 9. Cross-system summary

```text
Propose a weekly summary built only from this repository and its database: what changed, what is
waiting on a person, what failed. Do not connect any external tracker, document store or messaging
service; list which connectors would help and what data each would receive, so I can decide.
```

## Other things you can ask it

```text
Review docker-compose.prod.yml, deploy/ and docs/DEPLOYMENT.md as a hostile reviewer. What would
break or leak on a real server? Report only.
```

```text
Review the app for accessibility (WCAG 2.1 AA) and for use on a phone. Report findings by page, with
a proposed fix for each. Change nothing yet.
```

```text
Find code paths that no test covers and that could cause a wrong message to a supplier or a leak of an
identifier. Add tests only, as new files.
```

## Keep these for yourself

Sending anything, publishing DNS records, deploying, entering real keys, appointing a lawyer, and
switching on the safe-to-say channel.

## Bringing work back

Ask it to commit on its own branch. Then ask your reviewing agent to compare that branch with the
original before anything is merged:

```powershell
git -C C:\Users\A\Desktop\SupplyChainPulse fetch C:\Users\A\Desktop\SupplyChainPulse-antigravity <branch>
```
