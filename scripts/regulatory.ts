/**
 * The connection to official rule sources.
 *
 *   npm run regulatory                                     # sources, and what is waiting for review
 *   npm run regulatory -- --sources                        # what is registered, and on what terms
 *   npm run regulatory -- --poll                           # fetch new final rules into the queue
 *   npm run regulatory -- --poll --since=2026-10-01 --limit=50
 *   npm run regulatory -- --pending [--by="Amit"]           # the queue, with suggested trades; records what was shown
 *   npm run regulatory -- --show=<candidate id>            # one document in full
 *   npm run regulatory -- --promote=<id> --trades=hvac,plumbing --by="Amit"
 *   npm run regulatory -- --promote=<id> --trades=hvac --enforcement=2027-06-30 --by="Amit"
 *   npm run regulatory -- --dismiss=<id> --by="Amit" --note="agriculture, no trade we serve"
 *   npm run regulatory -- --auto --dry-run              # what would promote itself, and why not
 *   npm run regulatory -- --auto                        # promote what qualifies, unattended
 *   npm run regulatory -- --auto-list                   # what has gone through unattended
 *   npm run regulatory -- --trade-map                   # the CFR table automation relies on
 *
 * Polling contacts the Federal Register and nothing else. It is free and needs no key, but it is
 * still an outbound call to a government service, so it happens when asked rather than on a timer.
 *
 * **Promotion is the only path from a document to a live policy, and it is manual.** The register
 * states an agency and a CFR citation; it does not state which trades a rule binds, and a policy
 * with the wrong `affected_trades` does not fail loudly — it mails the wrong contractors. The
 * suggested trades shown in the queue come from the vocabulary matcher and are read by nothing.
 *
 * Promotion embeds the policy, which costs a fraction of a cent against the configured embedding
 * provider. `--fake` uses the synthetic provider for an offline smoke test; its vectors are
 * meaningless and a policy embedded that way will not match sensibly.
 */
import { recordCandidateQueue } from "@/lib/collect/surfaces";
import { closePool, getPool } from "@/lib/db/pool";
import { createDefaultEmbeddingProvider, loadEmbeddingConfig } from "@/lib/embeddings/provider";
import { createSyntheticEmbeddingProvider } from "@/lib/embeddings/synthetic";
import { consoleLogger } from "@/lib/logger";
import { autoPromotePending, listAutoPromoted } from "@/lib/regulatory/auto-promote";
import { describeTradeMap } from "@/lib/regulatory/trade-map";
import {
  dismissCandidate,
  getSource,
  ingestDocuments,
  listCandidates,
  listSources,
  promoteCandidate,
  recordPoll,
  regulatoryPosture,
} from "@/lib/regulatory/candidates";
import { fetchEuActs } from "@/lib/regulatory/eurlex";
import { fetchFinalRules } from "@/lib/regulatory/federal-register";

function flag(name: string): string | undefined {
  return process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
}
const has = (name: string): boolean => process.argv.includes(`--${name}`);

const DEFAULT_SOURCE = "US_FEDERAL_REGISTER";
/** How far back a first poll reaches when the source has never been polled. */
const FIRST_POLL_DAYS = 30;

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

async function main(): Promise<void> {
  const pool = getPool();

  // --- sources ---------------------------------------------------------------------------------
  if (has("sources")) {
    for (const source of await listSources(pool)) {
      console.log(`\n${source.code}  ${source.enabled ? "" : "(disabled) "}— ${source.name}`);
      console.log(`  ${source.homepage}`);
      console.log(`  jurisdiction: ${source.defaultJurisdiction}`);
      console.log(`  machine interface: ${source.apiBase ?? "none — this source is manual"}`);
      console.log(`  last polled: ${source.lastPolledAt ?? "never"}`);
      console.log(`  auto-promote: ${source.autoPromote ? "ON — certain citations become policies unattended" : "off"}`);
      console.log(`  licence: ${source.licenceNote}`);
    }
    console.log(
      "\nA disabled source is still registered: an operator entering a rule by hand needs to know\n" +
        "where it came from and on what terms, and a registry that lists only what is easy to poll\n" +
        "implies the rest does not exist.\n" +
        "\nEUR-Lex needs no registration — the CELLAR SPARQL endpoint is open, and the requirement\n" +
        "people cite applies to the separate SOAP service. What keeps it switched off is that no EU\n" +
        "boundary is loaded, so its rules would be scoped to US-FEDERAL and reach the wrong contractors.\n" +
        "\nIndia publishes no machine-readable gazette, and US states have no uniform interface.\n",
    );
    return;
  }

  // --- the table automation relies on ----------------------------------------------------------
  if (has("trade-map")) {
    console.log("\nCFR parts whose subject is fixed enough to imply trades without a person:\n");
    for (const row of describeTradeMap()) {
      console.log(`  ${row.cfr.padEnd(18)} ${row.confidence.padEnd(8)} ${row.trades}`);
      console.log(`  ${" ".repeat(18)} ${row.subject}`);
    }
    console.log("\nOnly 'certain' rows promote unattended. Everything else queues.\n");
    return;
  }

  // --- what has gone through unattended ----------------------------------------------------------
  if (has("auto-list")) {
    const promoted = await listAutoPromoted(pool);
    if (promoted.length === 0) {
      console.log("Nothing has been promoted automatically.");
      return;
    }
    console.log(`\n${promoted.length} policy(ies) promoted without a person:\n`);
    for (const policy of promoted) {
      console.log(`  ${policy.policyCode}  in force ${policy.enforcementDate}`);
      console.log(`    ${policy.title.slice(0, 84)}`);
      console.log(`    trades: ${policy.affectedTrades.join(", ")}  [${policy.mapVersion}]`);
      console.log(`    because: ${policy.rationale}`);
    }
    console.log("");
    return;
  }

  // --- promote what qualifies --------------------------------------------------------------------
  if (has("auto")) {
    const code = flag("source") ?? DEFAULT_SOURCE;
    const dryRun = has("dry-run");
    const embedding = loadEmbeddingConfig();
    const fake = has("fake");
    const provider = fake ? createSyntheticEmbeddingProvider() : createDefaultEmbeddingProvider(embedding);

    const result = await autoPromotePending(
      pool,
      { sourceCode: code, dryRun, logger: consoleLogger },
      { pool, embeddings: provider, canonicalWeight: embedding.canonicalWeight },
    );

    console.log(
      `
${result.considered} candidate(s) considered: ${result.promoted} ` +
        `${dryRun ? "would promote" : "promoted"}, ${result.leftForReview} left for a person.
`,
    );
    for (const item of result.items) {
      const mark = item.outcome === "promoted" ? (dryRun ? "would go" : "promoted") : "waiting ";
      console.log(`  ${mark}  ${item.documentNumber}  ${item.title.slice(0, 66)}`);
      if (item.trades.length > 0) console.log(`            trades: ${item.trades.join(", ")}`);
      console.log(`            ${item.reason}`);
    }
    console.log(
      "\nAn auto-promoted policy makes matching contractors eligible for policy notices, which the" +
        "\nmatcher queues. It does not send them: dispatch is still a command somebody runs.\n",
    );
    return;
  }

  // --- show one --------------------------------------------------------------------------------
  const showId = flag("show");
  if (showId !== undefined) {
    const candidate = (await listCandidates(pool, { limit: 1000 })).find((row) => row.id === showId);
    if (candidate === undefined) throw new Error("No such candidate.");
    console.log(`\n${candidate.documentNumber}  [${candidate.status}]  ${candidate.sourceCode}`);
    console.log(`${candidate.title}\n`);
    console.log(`  published:  ${candidate.publishedOn}`);
    console.log(`  effective:  ${candidate.effectiveOn ?? "not stated — you must supply --enforcement"}`);
    console.log(`  agencies:   ${candidate.agencies.join("; ") || "(none listed)"}`);
    console.log(`  suggested:  ${candidate.suggestedTrades.join(", ") || "(none — the text used no known trade term)"}`);
    console.log(`  triage:     ${candidate.scope} — ${candidate.scopeReason}`);
    console.log(`  url:        ${candidate.url}`);
    if (candidate.abstract !== null) console.log(`\n${candidate.abstract}\n`);
    return;
  }

  // --- promote ---------------------------------------------------------------------------------
  const promoteId = flag("promote");
  if (promoteId !== undefined) {
    const by = flag("by");
    const trades = (flag("trades") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value !== "");
    if (!by) throw new Error('--promote requires --by="<your name>": a promotion is an attributed decision.');
    if (trades.length === 0) {
      throw new Error(
        '--promote requires --trades=<slug,slug>. The suggestion in the queue is advisory; naming the ' +
          "trades a rule binds is the judgement this step exists for.",
      );
    }

    const embedding = loadEmbeddingConfig();
    const fake = has("fake");
    const provider = fake ? createSyntheticEmbeddingProvider() : createDefaultEmbeddingProvider(embedding);
    if (fake) console.log("--fake: synthetic vectors. This policy will not match sensibly.");

    const policyId = await promoteCandidate(
      pool,
      {
        candidateId: promoteId,
        affectedTrades: trades,
        jurisdiction: flag("jurisdiction"),
        enforcementDate: flag("enforcement"),
        policyCode: flag("code"),
        reviewedBy: by,
      },
      { pool, embeddings: provider, canonicalWeight: embedding.canonicalWeight },
    );
    console.log(`Promoted to policy ${policyId}, affecting ${trades.join(", ")}, recorded by ${by}.`);
    console.log("It will be cited by any requirement raised against it, and named in the intimations that follow.");
    return;
  }

  // --- dismiss ---------------------------------------------------------------------------------
  const dismissId = flag("dismiss");
  if (dismissId !== undefined) {
    const by = flag("by");
    const note = flag("note");
    if (!by || !note) {
      throw new Error('--dismiss requires --by="<your name>" and --note="why": somebody will ask.');
    }
    await dismissCandidate(pool, dismissId, by, note);
    console.log(`Dismissed by ${by}: ${note}`);
    return;
  }

  // --- poll ------------------------------------------------------------------------------------
  if (has("poll")) {
    const code = flag("source") ?? DEFAULT_SOURCE;
    const source = await getSource(pool, code);
    if (source === null) throw new Error(`No registered source ${code}. Try --sources.`);
    if (!source.enabled) throw new Error(`Source ${code} is disabled.`);
    if (source.apiBase === null) throw new Error(`Source ${code} has no machine interface; its rules are entered by hand.`);

    const since = flag("since") ?? source.lastDocumentDate ?? isoDaysAgo(FIRST_POLL_DAYS);
    const limitFlag = flag("limit");
    const limit = limitFlag === undefined ? 200 : Number.parseInt(limitFlag, 10);
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit must be a positive whole number, not ${limitFlag}`);

    console.log(`Polling ${source.name} for rules published since ${since} (limit ${limit})…`);
    // One register per adapter. The shape they return is the same; how they say it is not.
    const documents =
      code === "EU_EURLEX"
        ? await fetchEuActs({ since, limit, endpoint: source.apiBase })
        : await fetchFinalRules({ since, limit, apiBase: source.apiBase });
    const result = await ingestDocuments(pool, code, documents);
    await recordPoll(pool, code, result.newestPublishedOn);

    console.log(
      `\n${result.fetched} document(s): ${result.inserted} new, ${result.refreshed} refreshed, ` +
        `${result.settled} already reviewed and left alone.`,
    );
    console.log(
      `${result.reviewable} of the ${result.fetched} are in scope or unclassified; the rest cite only ` +
        "bodies of law this platform's trades do not live under.",
    );
    consoleLogger.info("Regulatory poll complete", { source: code, ...result });
    if (result.inserted > 0) console.log("\nReview them with --pending; nothing becomes a policy on its own.");
    return;
  }

  // --- the queue -------------------------------------------------------------------------------
  // The default queue hides what the CFR triage put out of scope; --all shows everything, because
  // a triage map is a judgement and the reviewer must be able to see past it.
  const reviewableOnly = !has("all");
  const pending = await listCandidates(pool, {
    status: "new",
    limit: has("pending") ? 100 : 10,
    // The summary prints "Oldest waiting", so it must be the oldest; the full review keeps newest first.
    oldestFirst: !has("pending"),
    reviewableOnly,
  });
  if (has("pending")) {
    if (pending.length === 0) {
      console.log("Nothing awaiting review.");
      return;
    }
    console.log(`\n${pending.length} document(s) awaiting review:\n`);
    for (const candidate of pending) {
      console.log(`  ${candidate.id}`);
      console.log(`    ${candidate.publishedOn}  ${candidate.documentNumber}  ${candidate.title.slice(0, 80)}`);
      console.log(
        `    effective ${candidate.effectiveOn ?? "not stated"} · suggested: ` +
          `${candidate.suggestedTrades.join(", ") || "none"}`,
      );
      console.log(`    [${candidate.scope}] ${candidate.scopeReason}`);
    }
    if (reviewableOnly) {
      console.log("\n(--all also lists documents the CFR triage put out of scope; the map is a judgement.)");
    }
    console.log('\nPromote: --promote=<id> --trades=<slug,slug> --by="<you>"');
    console.log('Dismiss: --dismiss=<id> --by="<you>" --note="<why>"\n');
    // What was shown, in the order shown (migration 0031). Pass --by="<you>" to record who saw it.
    await recordCandidateQueue(pool, pending, flag("by")?.trim() || "cli", { outOfScopeHidden: reviewableOnly });
    return;
  }

  // --- posture ---------------------------------------------------------------------------------
  const posture = await regulatoryPosture(pool);
  console.log(
    `Sources: ${posture.enabledSources} enabled of ${posture.sources}.\n` +
      `Queue:   ${posture.pendingReviewable} awaiting review ` +
      `(${posture.pending - posture.pendingReviewable} more triaged out by CFR citation), ` +
      `${posture.promoted} promoted, ${posture.dismissed} dismissed.` +
      (posture.oldestPendingDate === null ? "" : ` Oldest unreviewed published ${posture.oldestPendingDate}.`),
  );
  if (pending.length > 0) {
    console.log("\nOldest waiting:");
    for (const candidate of pending.slice(0, 5)) {
      console.log(`  ${candidate.publishedOn}  ${candidate.title.slice(0, 72)}`);
    }
  }
  console.log("\n--poll to fetch, --pending to review, --sources for what is registered and on what terms.");
  process.exitCode = posture.pendingReviewable > 0 ? 1 : 0;
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(closePool);
