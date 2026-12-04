# Parts, and who provides them

Principle, from the start of this project and restated in `docs/decisions/0001`: **any part may be built
in-house, bought from a service or product provider, or done another way, and you choose per part.**
The code supports that by putting each outside dependency behind a small interface (a "seam"), so
changing the choice changes one adapter and not the system.

This file is the record of the choices. It is yours to edit: change a "Your choice" cell and tell me, and
I build or swap the adapter. Nothing here is switched on by being listed.

## Already built behind a seam

| Part | In-house or provided today | Seam | Alternatives I know of | Your choice |
|---|---|---|---|---|
| Email sending | Provider adapters: file (dev), Postmark, Resend, SES. Nothing sends for real until you pick one and publish the DNS records | `lib/email/providers.ts` | any transactional email provider with webhooks | _not chosen_ |
| Embeddings | OpenAI `text-embedding-3-small`; offline synthetic provider for tests | `lib/embeddings/provider.ts` | other embedding APIs, a local model | OpenAI (current) |
| Address search and geocoding | Nominatim (free, no autocomplete); Google Places adapter; manual pin first-class | `lib/geo/geocoding.ts` | Mapbox, Pelias, others | Nominatim (current) |
| Rule sources | Official APIs only: Federal Register, EUR-Lex CELLAR | `lib/regulatory/*` | commercial regulatory-intelligence feeds | official sources (current) |
| Register re-check | Federal Register and EUR-Lex adapters | `lib/research/registers.ts` | a vendor feed that already tracks corrections | official sources (current) |
| Sanctions lists | OFAC SDN loaded in-house | `lib/compliance/*` | a commercial screening service (broader lists, fuzzy matching, support) | in-house, OFAC only (current) |
| Trade flows | IMF PortWatch, loaded in-house | `lib/trade/*` | UN Comtrade, CEPII BACI, commercial trade data | in-house, PortWatch (current) |
| Bounce and complaint feedback | Webhooks for SES, Postmark, Resend | `lib/outreach/feedback.ts` | provider-native dashboards | follows the email choice |

## Parts for the personalisation work, nothing chosen yet

| Part | Default I would build | Could be provided by | Why it matters to the choice | Your choice |
|---|---|---|---|---|
| Company profile capture | in-house form and table | a CRM, or a business-data enrichment provider | enrichment sends company names to a third party; in-house keeps data with you | _not chosen_ |
| Exposure and outcome logging | in-house tables (append-only) | a product-analytics or event-tracking service | outsourced tracking sends what reviewers see to a third party | _not chosen_ |
| Ranking and relevance model | in-house, simple and inspectable first | a hosted recommender or an LLM service | an outside model must still obey: only reasoned human labels, hard constraints as filters after ranking, explainable results | _not chosen_ |
| Trade-relatedness priors | CEPII BACI (Etalab 2.0 licence, commercial reuse with attribution) | UN Comtrade (UN replied 2026-12-02: no subscription or re-dissemination licence needed for the use as described) | licence terms, see `docs/PERSONALISATION_SOURCES.md` | _not chosen_ |
| Safe-to-say channel | in-house, off by default, awaiting legal review | a specialist whistleblowing or ethics-line provider | such providers carry their own confidentiality and legal-process commitments, which a lawyer should compare with the in-house design | _not chosen_ |
| Legal review | a lawyer you appoint | n/a | required before the safe-to-say channel is switched on | _not chosen_ |

## How a choice is applied

1. You mark a cell. 2. I add or swap the adapter behind the seam, additively. 3. Anything that sends data
to a third party is listed here first and needs your yes, because sending content to an external service
publishes it.
