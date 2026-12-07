# From prototype to a product people pay for

What separates an AI-built prototype from a commercially run version of the same job, which of those
differences this repository has closed, and which only a person can close. Written 2026-12-07.

**Evidence base, and its limits.** Practitioner write-ups on why AI-generated apps fail after the demo
(missing authorisation checks, thin auth, no rate limiting, no observability, thin tests, one live
environment, no connection pooling) and generic production-readiness checklists. Review sites for
supply-chain compliance tools were sparse: most list "pricing on request" and few or no reviews, so
**nothing here is drawn from customer reviews of competing products**. Several statistics quoted in
those write-ups could not be traced to a primary study and are not repeated here.

## What separates the two

| Area | Typical prototype | Commercial product | This repository |
|---|---|---|---|
| Correctness under review | Works on the demo path | Wrong answers are measured, owned, and guarded | Strong: guard tests per past mistake, mistake log, claim verification, 1,400+ tests |
| Access control | Login screen only | Every route protected; limits on guessing | Gate on every route when `REQUIRE_SIGN_IN=1`; sign-in throttle added 2026-12-07 |
| Configuration safety | Defaults that work | Refuses to start weakly configured | Preflight blocks start-up |
| Data safety | None | Tested backups, restore practised, retention | Daily backup, age health check, restore-to-new-database; off-site copy is yours |
| Observability | Console logs | Health, alerts, error tracking | Health endpoint, silent-failure checks; **no alerting or error service** |
| Release process | Deploy and hope | CI gate, staged release, rollback | CI workflow exists; single environment; rollback = restore + checkout |
| Customers | One operator | Accounts, tenants, roles, billing | **Not built** (see below) |
| Legal | None | Terms, privacy, data-processing terms, licences of data used | Data-source terms recorded (`docs/PERSONALISATION_SOURCES.md`); **no terms or privacy notice** |
| Demand | None | Paying users who return | **Unproven** |

## What is deliberately not built, and why it needs a decision

1. **Customer accounts, tenants and billing.** The sign-in is stated in its own source file to be a
   lock on an internal console; customers need real accounts, tenant isolation on every table, and a
   payment provider. This is a product decision (who pays, how much, per what) and a build-or-buy
   choice under ADR 0001 rule 9. Building it before knowing the buyer is the most common way to spend
   months on the wrong thing.
2. **Legal documents.** Terms, a privacy notice and a data-processing agreement have to be written by
   a lawyer for the jurisdiction you sell in. The safe-to-say channel stays off until reviewed.
3. **Error tracking and alerting.** Which service, and what it may receive, is your choice.
4. **Customers.** A product earns because someone with the problem chooses to pay. Nothing in the code
   can substitute for finding out whether estimators and procurement leads at owner-operated
   industrial businesses will.

## Cheapest way to find out whether it earns

Before building any of item 1, put the existing console in front of three to five people in the
named user group, using real rules and their real requirements, and watch whether they act on what it
tells them. Then ask what they would stop using today to pay for it. Record each person's decision and
written reason in the same way the system records its own (`human_decisions`).

## Honest state

Ready to run for one trusted team on one server, with the caveats in `docs/DEPLOYMENT.md`. Not ready
to be sold as a service to strangers. "Passed every aspect" is not something a repository can show:
the unproven rows above are properties of a business and a legal position, not of code.
