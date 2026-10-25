/**
 * Sending what is waiting, from the command line.
 *
 *   npm run outreach:send                                   # posture: what is queued, sent, stuck
 *   npm run outreach:send -- --dry-run                      # compose and gate everything, send nothing
 *   npm run outreach:send -- --send --by="Amit"             # actually send
 *   npm run outreach:send -- --send --by="Amit" --channel=requirement_intimation --limit=10
 *   npm run outreach:send -- --stuck                        # deliveries claimed and never settled
 *   npm run outreach:send -- --settle=<id> --delivered --by="Amit" --note="SES console shows it went"
 *
 * `--send` is required to send. Without it this reports and exits, because the difference between
 * "show me" and "do it" should never be a flag you forget. `--by` is required with `--send` for the
 * same reason every other decision here is attributed: the ledger records who ran it.
 *
 * With `EMAIL_PROVIDER` unset the provider is `file`, which writes `.eml` files to `EMAIL_OUTBOX_DIR`
 * and sends nothing. Everything else — the gate, the ledger, the footer, the headers, the status
 * transitions — runs exactly as it would for real, so a dry run through `file` genuinely exercises
 * the path rather than approximating it.
 *
 * Exit code is 1 when something needs attention: a refusal, a failure, or a stuck delivery.
 */
import { closePool, getPool } from "@/lib/db/pool";
import { createEmailProvider, isEmailConfigured, loadEmailConfig } from "@/lib/email/providers";
import {
  abandonDelivery,
  sendPending,
  sendingPosture,
  stuckDeliveries,
  type DeliveryChannel,
  type SendOutcome,
} from "@/lib/email/sender";
import { consoleLogger } from "@/lib/logger";
import { loadOutreachSender } from "@/lib/outreach/compliance";

function flag(name: string): string | undefined {
  return process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
}
const has = (name: string): boolean => process.argv.includes(`--${name}`);

function reportOutcome(outcome: SendOutcome, dryRun: boolean): void {
  const verb = dryRun ? "would send" : "sent";
  console.log(
    `\nProvider ${outcome.provider}${outcome.delivers ? "" : " (writes files, sends nothing)"}: ` +
      `${outcome.attempted} considered, ${dryRun ? outcome.items.filter((i) => i.outcome === "would_send").length : outcome.sent} ${verb}, ` +
      `${outcome.failed} failed, ${outcome.refused} refused.\n`,
  );
  for (const item of outcome.items) {
    const mark = { sent: "sent    ", would_send: "would go", failed: "FAILED  ", refused: "REFUSED " }[item.outcome];
    console.log(`  ${mark} ${item.label} <${item.recipient}>  [${item.channel}]`);
    if (item.reason !== null) console.log(`           ${item.reason}`);
    if (item.providerMessageId !== null) console.log(`           ${item.providerMessageId}`);
  }
}

async function main(): Promise<void> {
  const pool = getPool();

  // --- settle one stuck delivery by hand -------------------------------------------------------
  const settleId = flag("settle");
  if (settleId !== undefined) {
    const decidedBy = flag("by");
    const note = flag("note");
    const delivered = has("delivered");
    if (!delivered && !has("lost")) {
      throw new Error("--settle needs --delivered or --lost: only you can say whether that message went out.");
    }
    if (!decidedBy || !note) {
      throw new Error('--settle requires --by="who decided" and --note="why": marking a send lost risks a duplicate.');
    }
    await abandonDelivery(pool, settleId, delivered ? "delivered" : "lost", decidedBy, note);
    console.log(`Delivery ${settleId} settled as ${delivered ? "delivered" : "lost"} by ${decidedBy}.`);
    return;
  }

  // --- stuck report ----------------------------------------------------------------------------
  const stuck = await stuckDeliveries(pool);
  if (has("stuck") || stuck.length > 0) {
    if (stuck.length === 0) {
      console.log("No deliveries are stuck.");
    } else {
      console.log(`\n${stuck.length} delivery(ies) claimed and never settled — whether they went out is unknown:\n`);
      for (const row of stuck) {
        console.log(`  ${row.id}  ${row.recipient}  via ${row.provider}  ${row.startedAt}Z (${row.minutesStuck} min)`);
      }
      console.log("\nCheck the provider's own log, then settle each one:");
      console.log('  npm run outreach:send -- --settle=<id> --delivered --by="<you>" --note="<evidence>"');
      console.log('  npm run outreach:send -- --settle=<id> --lost      --by="<you>" --note="<evidence>"\n');
    }
    if (has("stuck")) {
      process.exitCode = stuck.length > 0 ? 1 : 0;
      return;
    }
  }

  // --- posture ---------------------------------------------------------------------------------
  const posture = await sendingPosture(pool);
  console.log(
    `Waiting: ${posture.queuedMatches} queued match(es), ${posture.approvedIntimations} approved intimation(s).\n` +
      `Ledger:  ${posture.sent} sent, ${posture.failed} failed, ${posture.stuck} in flight.` +
      (posture.lastSentAt === null ? " Nothing has ever been sent." : ` Last sent ${posture.lastSentAt}Z.`),
  );

  const send = has("send");
  const dryRun = has("dry-run");
  if (!send && !dryRun) {
    console.log("\nAdd --dry-run to see what would go, or --send --by=\"<you>\" to send it.");
    process.exitCode = stuck.length > 0 ? 1 : 0;
    return;
  }

  // --- configuration ---------------------------------------------------------------------------
  if (!isEmailConfigured()) {
    throw new Error(
      "EMAIL_FROM_ADDRESS is not set, so there is no sender address to send from. See .env.example.",
    );
  }
  const sender = loadOutreachSender(process.env);
  if (sender === null) {
    throw new Error(
      "No outreach sender identity is configured (OUTREACH_SENDER_LEGAL_NAME, OUTREACH_SENDER_POSTAL_ADDRESS, " +
        "OUTREACH_PUBLIC_BASE_URL). Commercial email is unlawful without one, so nothing will be sent.",
    );
  }
  const config = loadEmailConfig();
  const provider = createEmailProvider(config);

  const operator = flag("by");
  if (send && !operator) {
    throw new Error('--send requires --by="<your name>": the ledger records who sent each message.');
  }

  const channel = flag("channel") as DeliveryChannel | undefined;
  if (channel !== undefined && channel !== "match_outreach" && channel !== "requirement_intimation") {
    throw new Error(`--channel must be match_outreach or requirement_intimation, not ${channel}`);
  }
  const limitFlag = flag("limit");
  const limit = limitFlag === undefined ? undefined : Number.parseInt(limitFlag, 10);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error(`--limit must be a positive whole number, not ${limitFlag}`);
  }

  if (send && provider.delivers) {
    console.log(`\n*** ${provider.name} will actually deliver these messages. ***`);
  }

  const outcome = await sendPending(pool, provider, config, sender, {
    operator: operator ?? "dry-run",
    limit,
    channels: channel === undefined ? undefined : [channel],
    dryRun: !send,
    logger: consoleLogger,
  });

  reportOutcome(outcome, !send);
  if (!provider.delivers && send) {
    console.log(`Written to ${config.EMAIL_OUTBOX_DIR}/. Nothing left this machine.`);
  }
  process.exitCode = outcome.failed > 0 || outcome.refused > 0 || stuck.length > 0 ? 1 : 0;
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(closePool);
