# Starting personalisation without usage: sources and data

Research notes, 2026-11-19. Nothing here is built. Each item says how it was checked:
**read** = I opened the primary page; **snippet** = from a search result only; **memory** = not checked.
Where a claim is secondhand it is marked, and numbers from search summaries are approximate.

## 1. What the big systems do before they have usage

| System | What is documented | Check |
|---|---|---|
| Instagram (Explore, 2020 post) | Users with little engagement get "fallback graph exploration": seeds are accounts followed by accounts the user already liked. "Extremely new users" start with popular media, then parameters adapt to their first responses. | read |
| Instagram (2023 post) | Four stages (retrieval, two ranking stages, re-rank); models fine-tuned hourly. The page does not discuss new users. | read |
| YouTube (RecSys 2016) | Two stages: candidate generation, then ranking. Its cold-start handling (demographic priors, "example age") could not be confirmed: the PDF was unreadable here. | abstract read; rest not verified |
| Netflix (Gomez-Uribe and Hunt 2015) | Offline experiments were "not as highly predictive of A/B test outcomes" as hoped, so live tests remain necessary. Business-value figures (80% of viewing, $1B a year) are secondhand. | snippet |
| Netflix artwork | Contextual bandits; quickly personalising new titles is listed by Netflix as an open problem. | snippet |

The shared pattern: **a general, public-signal default first, a fast adaptation step on the first responses, and exploration kept deliberately small.**

## 2. Problems with the same shape that do not say "recommender"

| Field | Why it matters here | Check |
|---|---|---|
| Technology-assisted review (legal e-discovery), continuous active learning (Cormack and Grossman) | A reviewer queue ranked by what reviewers decided. It cold-starts from a short query or one relevant document, and reports over 90% recall on TREC 2015. Stopping ("when are we done") is the open problem. | snippet |
| ASReview (systematic-review screening) | Open-source active learning that reorders records after each reviewer label. | snippet |
| Learning from annotator rationales (Zaidan and Eisner 2007 onward) | Reasons improve classifiers; one reasoned example is reported worth up to 20 label-only ones. That ratio is secondhand. | snippet |
| Degenerate feedback loops (DeepMind, arXiv 1902.10730; bias surveys) | Training on what the system itself surfaced amplifies popularity and exposure bias. Supports the rule that automatic decisions are never labels. | snippet |
| Offline evaluation with logged propensities (IPS, SNIPS) | Valid only if what was shown, and with what probability, was logged. **Log exposure from the first day.** | snippet |
| Preference elicitation | Asking about attributes (categories) beats asking about individual items, and too many unfamiliar questions cause drop-out (YouTube Music study). | snippet |
| Critiquing recommenders | Users correct a recommendation with a reason, and the model updates from it. | snippet |

## 3. Domain-specific research

- **Supplier recommendation** (Coscrato and Bridge 2024, arXiv 2403.01301): a factorization machine with side information beat a popularity baseline on real road-freight procurement events. Preliminary, and the authors note little prior work. snippet.
- **Relatedness and the product space**: a country's next exports are predicted by proximity to what it already makes. The analogue for us is relatedness between a company's products and a rule's affected trades. One benchmark found co-occurrence link prediction only marginally better than random in some settings, so it needs checking before trusting. snippet.
- **Supply-chain link prediction** (Mungo et al. 2023): gradient boosting on firm sales, sector and distance. It used commercial data (Compustat, FactSet) and one government VAT dataset, and **transferred poorly between countries**. A caution for sharing learning across companies. snippet.
- **Regulatory relevance classification**: no ready labelled Federal Register dataset exists. RegData (QuantGov) lacks industry relevance in the release described; an IBM 2019 compliance-alert system used bag-of-words classifiers. We would generate our own labels, which is what the learning loop is for. snippet.
- **Federated / differentially private sharing across tenants**: proposals and research papers only, no production system found. snippet.

## 4. Public data, with access and licence as far as verified

| Source | Useful for | Access and terms | Check |
|---|---|---|---|
| UN Comtrade | Bilateral trade by product | Free account: 100K records per call, 500 calls a day, no bulk files. Data is "for internal use only", not re-disseminable as-is; attribute "Source: UN Comtrade". Read the licence agreement before building a derived product. | read (mirror host) |
| CEPII BACI | Reconciled bilateral HS6 trade, about 200 countries, 5000+ products | "Last update: January 2026". **Licence and any Comtrade-subscription requirement NOT verified**: the BACI page returned 404, and search results conflict (Etalab 2.0 versus subscriber-only). Check before use. | index read only |
| EU BTI (EBTI) | Binding classification decisions with written justifications, over 250,000 valid decisions (2018 figure) | Public database. Sources disagree on whether invalid decisions are also public. | snippet |
| US CBP CROSS rulings | Classification rulings and their reasoning, 1989 on | Search system; the data.gov entry lists no bulk file; US government works. Not all rulings are included yet. | read |
| USAspending | Who won which US federal contract | No key needed; zipped bulk award files; FY2007 appears to be the earliest archive (first listing page only). Recipient fields and terms NOT verified. | partly read |
| TED (EU tenders) | EU award notices | Monthly and daily XML packages; CSV subset 2006 to 2023, licences vary by file (CC BY 4.0 for 2022 files). Winner-name field NOT confirmed (the codebook PDF was not read). Fair-usage limits not published in what I read. | partly read |
| Open Supply Hub | Production facilities, parent company, certifications, product types, lead time | CC BY-SA 4.0 (share-alike); 5,000 free downloads a year, more is paid. | read |
| MultiEURLEX / EURLEX57K | Expert-labelled EU legislation (EuroVoc), the only large labelled regulatory corpus found | HF card says CC-BY-4.0 in one place and cc-by-sa-4.0 in another: check the files page. Non-parallel version: 11,000 train documents per language, 5 languages. | read |
| Global Trade Alert | Trade-policy interventions since 2008 | Core data free to browse and export; richer sets (NIPO, US tariff estimates) licensed. | snippet |
| Open contracting (OCDS) | Procurement awards | Good in the UK; India federal data judged insufficient by one report, state level exists (Himachal Pradesh). | snippet |
| PMGraph | Manufacturer to product links (8,888 manufacturers, 110k edges) | Hugging Face; not opened here. | snippet |
| HS to NAICS concordances (Pierce and Schott; R package `concordance`) | Mapping products to industries for exposure | Public; coverage to about 2017 in the R package, check recency. | snippet |

**Not found free:** a firm-to-firm "who supplies whom" dataset. Those are commercial (Compustat, FactSet, ORBIS). Public buyer-to-winner awards (USAspending, TED) are the nearest open substitute.

## 5. What this suggests (design inference, not a finding)

1. **Tier 0, public priors, before any usage.** What we already have (CFR trade map, triage) plus relatedness from trade data and classification rulings text.
2. **Tier 1, ask the company about itself in categories**, not about individual rules: products imported (HS chapters), origin countries, sectors, whether they are buyer or supplier.
3. **Tier 2, reasoned decisions drive a review queue** (continuous active learning shape), starting from a seed, with a stopping view.
4. **Tier 3, small exploration with logged propensities**, so offline evaluation is possible later.
5. **Tier 4, cross-company learning only as aggregates**, and only after checking transfer, since firm-network models transferred poorly across countries.

Guardrails already in place and supported by the research: automatic promotions are never labels; a label needs a human decision and a reason.

## 6. Not verified

YouTube paper cold-start details; Netflix value figures; BACI licence; TED winner fields and limits; USAspending recipient fields and terms; CROSS bulk availability; the "20 documents" rationale ratio; HF licence conflict; most volume figures.

## 7. Resolved on 2026-11-19

| Item | Result | Check |
|---|---|---|
| BACI licence | Item page states "Licence: Etalab 2.0". Version 202601 (30 Jan 2026), HS92 (1995 to 2024) through HS22 (2022 to 2024), 200 countries. CIF costs removed from import values; each reporter's reliability weights the reconciled value; source is UN Comtrade. The Etalab terms and any Comtrade subscription condition were **not read**. The 2010 statement that BACI is "freely available online to users of COMTRADE" is not confirmed for the current release. | read |
| Comtrade internal use | "may be used internally for research, analysis, processing, modelling and AI". Re-dissemination as-is is prohibited; new indicators count as transformation; a few tables or graphs may be published; attribute "Source: UN Comtrade". | read |
| Comtrade commercial use | Licence section 5 prohibits commercial exploitation without UN permission; a paid dashboard is exempt under 100,000 original records; commercial APIs need a fee. A paid alert service using the data is not addressed: ask subscriptions@un.org. Scraping is barred; use the API. | read |
| MultiEURLEX / EURLEX57K licence | Disagree within the same card: header cc-by-sa-4.0, prose CC-BY-4.0. Zenodo says CC BY 4.0. MultiEURLEX documents 1958 to 2016 (train 1958 to 2010, dev 2010 to 2012, test 2012 to 2016); Zenodo file 2.8 GB. EURLEX57K 45,000 train / 6,000 dev / 6,000 test, about 50 MB. | read |
| EU BTI | Commission page: "All valid and invalid BTI decisions are available in the public EBTI database"; confidential information protected. Bulk access, fields and reuse terms not found. | read |
| CBP CROSS | Pages are script shells. No bulk or API information found; catalogue licence "U.S. Government Works". | read |
| USAspending | Repository labelled CC0-1.0. Data dictionary confirms `federal_action_obligation`, `funding_agency_name`, `recipient_doing_business_as_name`. Recipient name, UEI, country and NAICS appear in a summary only; PSC not seen; no DUNS. Earliest archive appears to be FY2007 (first listing page only). | partly |
| TED | Monthly and daily XML packages exist. CSV 2006 to 2023, licence per file (summary only). Winner and value columns **still unverified**: the codebook PDF is saved locally and needs a PDF reader. Fair-usage limits not found. | partly |
| YouTube 2016 paper | **Still unread**: the PDF is saved locally and needs a PDF reader. | not read |
| Project alignment | The specification's own signal feeds (spec section 5) already name SAM.gov, USAspending, TED and UK OCDS, so the same sources can supply award history for priors. | read |

Still open: Etalab 2.0 text; TED and USAspending field lists; CROSS and EBTI bulk access and reuse
terms; the Comtrade commercial question; the HF licence conflict.

## 8. Resolved on 2026-11-20 (supersedes the open items in section 7)

Read this time with a PDF reader (pypdf, installed in a throwaway environment outside the project).

| Item | Result | Check |
|---|---|---|
| YouTube 2016 paper | "Demographic features are important for providing priors so that the recommendations behave reasonably for new users." Region and device are embedded; gender, logged-in state and age are inputs. An **"example age"** feature lets the model represent upload time, because "users prefer fresh content, though not at the expense of relevance". It also names freshness as a design goal: the system should model new content and the user's latest actions. | read |
| TED CSV codebook (v3.4, 2021-12-06) | Contract-award columns exist: `WIN_NAME`, `WIN_NATIONALID` (newer forms only), `WIN_ADDRESS`, `WIN_TOWN`, `WIN_POSTAL_CODE`, `WIN_COUNTRY_CODE`, `B_CONTRACTOR_SME`, `AWARD_VALUE_EURO` (and a cleaned `_FIN_1` form), and CPV codes. The data is "provided as is", from unverified contracting-authority output; values are only partly cleaned; older data is lower quality. The codebook states no licence. | read |
| Etalab 2.0 (BACI's licence) | Free, non-exclusive reuse for commercial or non-commercial purposes, worldwide, unlimited period: copy, adapt, transform, redistribute, exploit commercially. Condition: acknowledge the source and the date of the last update; no implied official endorsement. | read |
| USAspending fields | Official data-dictionary crosswalk lists `recipient_name`, `recipient_uei`, `recipient_country(_code)`, `recipient_parent_name/uei`, `naics_code`, `product_or_service_code` (PSC), `awarding_agency_name`, `federal_action_obligation`, `country_of_product_or_service_origin`, CAGE code. No DUNS. | read |
| USAspending archive depth | Pre-built per-agency archives begin at **FY2007** (no keys for FY2001 to FY2006). An earlier snippet saying older data exists through the bulk API was not confirmed. | read |
| EURLEX57K | Official-style source is archive.org, 50,289,403 bytes, which matches the dataset card's stated download size. | read |
| CBP CROSS | No official bulk export or documented API found. Third-party scrapers use an undocumented backend and warn a ruling can be superseded without a link. Terms for automated access not read. Treat as search-only. | snippet |
| EU BTI | No official bulk export or open-data licence statement found; third-party sites sell weekly datasets. The record count is disputed between sources. | snippet |
| TED fair use | Official legal notice: editorial content is CC BY 4.0. The API fair-usage figure (one source says 700 requests a minute) is secondhand. New notices publish once per business day. | snippet |
| Comtrade, commercial | Unchanged: no source addresses a paid alert service. Base licence prohibits commercial exploitation without UN written permission; permission requests go to comtrade@un.org; the World Bank's WITS copy is stricter ("may not be distributed for profit"). | snippet |

### Downloaded (all under `.cache/external/`, which is gitignored; nothing was executed)

| Folder | File | Size | Source |
|---|---|---|---|
| `baci-hs17-v202601/` | `BACI_HS17_V202601.zip` (HS17 nomenclature, 2017 to 2024) | 794,583,540 bytes | cepii.fr |
| `baci-hs17-v202601/` | `release_notes_202601.pdf` | 283,163 bytes | cepii.fr |
| `etalab/` | `open-licence.pdf` | 99,941 bytes | etalab.gouv.fr |
| `usaspending-docs/` | `Data_Dictionary_Crosswalk.xlsx` | 110,540 bytes | files.usaspending.gov |
| `eurlex57k/` | `dataset.zip` | 50,289,403 bytes | archive.org |

Not downloaded: BACI HS92 (2.4 GB, 1995 to 2024) and HS22 (301 MB), TED CSV files (the guessed URL needs
authorisation), CROSS and BTI rulings (no sanctioned bulk route).

## 9. Findings for the safe-to-say and tone decisions (2026-11-20)

| Topic | What was found | Check |
|---|---|---|
| NASA Aviation Safety Reporting System | FAA-funded, NASA-run. Reports are held in confidence rather than anonymous, then de-identified and put into a searchable database used for learning. Limited protection from enforcement for events that do not cause an accident, with stated exceptions (for example accidents and wilful violations); a violation can still appear on a person's record if the regulator acts. Check the FAA advisory circular for exact terms. | snippet |
| Just culture (Reason 1997; Marx 2001) | Console for human error, coach for at-risk behaviour, punish only reckless behaviour. Fear of negative consequences is the commonest reason errors go unreported. It fails when adopted as mechanics without the underlying culture. | snippet |
| ISO 37002 whistleblowing guidance | Protects the identity of the reporter and the person reported; covers handling breaches of confidentiality and retaliation; voluntary and complementary to local law. | snippet |
| EU Whistleblower Directive, Article 16 | Identity is kept to authorised staff without explicit consent, but may be disclosed where EU or national law requires it in investigations or court proceedings, with prior written notice unless that would jeopardise the proceedings. Breaching confidentiality is penalised. | snippet |
| India DPDP Act 2023 | Consent must be specific and not bundled; withdrawal as easy as giving consent; processing stops and data is erased on withdrawal or when the purpose is served; fiduciaries stay responsible for their processors. | snippet |
| GDPR and model training | Needs a stated lawful basis; reusing data for training is further processing and must pass a compatibility test; pseudonymised data is still personal data; legitimate interest is not available for special-category data. | snippet |
| Politeness | Brown and Levinson treat corrections and refusals as face-threatening and offer softening strategies. Evidence on polite versus blunt correction by AI assistants specifically is thin; most studies are of robots, tutoring systems and chatbots. | snippet |
| Lawful tariff levers | First-sale valuation, foreign trade zones and duty drawback are lawful when documented; the risk is weak documentation. Transshipment and undervaluation are a separate category that enforcement targets. Confirm against 19 CFR and current CBP guidance. | snippet |
| US customs prior disclosure (19 USC 1592(c)(4), 19 CFR 162.74) | Telling CBP before it opens an inquiry reduces penalties, often to interest on unpaid duties for negligence; unpaid duties must still be paid; incomplete disclosures may not qualify. | snippet |

BACI HS17 file verified after download: the archive passes its integrity check and holds one CSV per year
2017 to 2024 plus product and country code tables. Columns are `t` year, `i` exporter, `j` importer,
`k` HS6 product, `v` value in thousand USD, `q` quantity in metric tons (from its own Readme, release date
22 January 2026). The CEPII item page gives 30 January 2026 as the last update; both are January 2026.

## 10. UN Comtrade's written reply (2026-12-02)

The question was sent to comtrade@un.org on 2026-12-01. The reply, from the same address, says:
"As described below, your application would not require a premium subscription or license for
re-dissemination." It points to https://uncomtrade.org/docs/re-dissemination-of-data/.

**It covers the application as we described it:** Comtrade data used internally to compute indicators
that rank alerts; paying customers see ranked alerts and possibly a derived indicator or a small chart;
they receive no Comtrade records, and neither the data nor a download of it is offered. If any of that
changes, ask again.

| We asked | Answer (reply, plus the linked page, read 2026-12-04) |
|---|---|
| 1. Is internal use to compute derived indicators permitted? | Yes: the page lists research, analysis, processing, modelling and AI as internal use. |
| 2. Does showing derived indicators to paying customers need permission or a fee? | The reply: no premium subscription or re-dissemination licence, as described. The page: a subscription service counts as commercial; genuinely new indicators are substantial transformation with no distribution fee, and a paid report of indicators built from over 100,000 records may carry a limited amount of original data. |
| 3. What attribution wording is required? | "Source: UN Comtrade". |
| 4. Do the same terms apply through CEPII BACI? | Not answered by either. BACI's own licence (Etalab 2.0) was read; attribute both. |

**Rules to keep the product inside this** (our reading of the page, not legal advice):

- Show derived indicators. Any original Comtrade values stay limited: a few tables or charts.
- No download, export, API or streaming of Comtrade records. A commercial API gets no small-data exemption.
- Reformatting, renaming, sorting, filtering, pivoting or rounding is not transformation.
- Showing original records beyond that in a paid product: either the database holds under 100,000
  original records in total (all stored, not only shown), or arrange a licence (subscriptions@un.org).
- Print "Source: UN Comtrade" wherever an indicator or chart built on it appears.
- Bulk download needs a premium subscription (an access limit, separate from the licence).

The page is not consistent with itself: some passages say any charged access or for-profit analytics
application needs a distribution licence (one example names a premium institutional subscription),
others say transformed data and limited publication need none. The written reply on our own
description is what we rely on. Keep that email.
