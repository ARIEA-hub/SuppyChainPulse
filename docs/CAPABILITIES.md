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

Tools: `npm run research -- --brief=<id> | --verify=<id> | --sources | --search="…"`, and the page
`/requirements/<id>/brief`. Only `--verify` (and its button) calls a government service or writes.

Known limits, stated plainly:

- Register re-check exists for the Federal Register and EUR-Lex only. Indian and US-state sources are
  entered by hand and report `unverified`, not `verified`.
- Credibility needs 5 re-checks before "track record" says anything. Until then it says "no evidence".
- Brief results from the register are shown with their age; after 7 days the brief says to re-run.
- "Credible is not correct." A rating never turns an unchecked claim into a verified one.

### Data (pending; needs your go-ahead)

Public port-flow data first (commonly applicable to every company on the platform): cleaning and a
quality report, trends and statistics, SVG charts, key findings, and a "is this data misleading?"
check (coverage gaps, revisions, definitional changes).

Stance on data tiers:

1. **Public** data that applies to most users' traits and parameters.
2. **Usage** data (what operators accept, withhold, correct), recorded with reasons.
3. **Our own dataset**, compiled gradually from 2, never from the system's own outputs.

Guardrail: only **human-labelled decisions with a reason** feed personalisation. A model trained on
its own predictions learns its own errors with growing confidence.

### Business / finance (pending; needs your go-ahead)

Supply-chain only: landed cost and working-capital breakdown, sensitivity (which input moves profit
most), a budget for a sourcing decision, comparison of options, and a one-page breakdown. No general
accounting, close or audit work.

## Learning from mistakes: reason, countermeasure, guard

Learning means recording *why* it happened and putting something in the way of a repeat, not just
fixing the instance. Real mistakes from this project:

| Mistake | Reason | Countermeasure | Guard |
|---|---|---|---|
| A blocked DNS lookup reported a domain as having no SPF record | "Could not ask" was folded into "answered: none" | Separate `unchecked` / `could_not_check` outcomes everywhere | Tests that an unreachable register is never "not found" or "verified" |
| State-name matching over-reached (substring hits) | Matching on fragments, not whole names | Name every state, scope every state | State guard tests |
| "Within 23 weeks" went wrong once approved weeks later | Relative wording computed at drafting time | `stale` status detects it before sending | `claims.test.ts` stale case; root-cause fix (quote an absolute date) is proposed, not yet made |
| Two Redis tests timed out | Stale containers on the same Redis db | Test Redis db 3 | Documented in GUIDE §11 |
| Regex mangled by shell heredocs | Tool layer rewrites backslashes | Write code with the file tools; scan for control characters | Noted in project memory |

## Decisions waiting on you

- Continue with the Data track and the Finance track?
- Change drafting to quote an absolute date instead of "within N weeks" (modifies `lib/suppliers/capability.ts`)?
- Block approval while a claim is in conflict (modifies approval behaviour)? Today the brief warns; it does not block.
