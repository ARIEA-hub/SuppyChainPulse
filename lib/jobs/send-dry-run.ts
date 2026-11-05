/**
 * The daily answer to "what would go out if somebody ran the sender now?" — written to the log, and
 * nothing else.
 *
 * **This job cannot send.** Sending real mail stays a command with a person's name on it. Two
 * independent things enforce that here, so that neither being wrong is enough:
 *
 *   1. `sendPending` is called with `dryRun: true`, a literal in this file that no setting reaches.
 *      In a dry run every message is composed and every compliance gate is run — the refusals it
 *      reports are the real ones — and then the transaction is rolled back.
 *   2. The provider handed to it is a stand-in whose `send` throws. Even a future edit that flipped
 *      the flag could not deliver anything, because there is nothing behind it that delivers.
 *
 * The report needs no email configuration for its first half: how many matches are queued and how
 * many intimations are approved is a question about the database, answerable on a deployment that
 * has never been given a sender address. Only the second half — which of them the gates would let
 * through — needs the sender identity, and when it is missing the log says that part was skipped and
 * why, rather than going quiet.
 *
 * Nothing in the log is a recipient. The database's gate errors name the address they refused, so
 * every line passes through a redacting logger, and items are identified by their ids.
 */
import type { Pool } from "pg";
import { isEmailConfigured, loadEmailConfig, type EmailProvider } from "@/lib/email/providers";
import { sendingPosture, sendPending, type SendOutcome } from "@/lib/email/sender";
import { SEND_DRY_RUN_JOB } from "@/lib/jobs/heartbeat";
import { redactAddresses, redactingLogger } from "@/lib/jobs/redact";
import { runStep, type StepDetail, type StepOutcome } from "@/lib/jobs/run-step";
import { consoleLogger, type Logger } from "@/lib/logger";
import { loadOutreachSender } from "@/lib/outreach/compliance";

export { SEND_DRY_RUN_JOB };

/** Enough to cover a real backlog; the cap exists so one bad day cannot flood the log. */
const REPORT_LIMIT = 200;

export interface SendDryRunDeps {
  pool: Pool;
  logger?: Logger;
  /** Defaults to the process environment. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Replaceable so a test can assert exactly how it is called. */
  sendPendingFn?: typeof sendPending;
}

/** A provider that exists to be unable to deliver. */
function refusingProvider(name: EmailProvider["name"]): EmailProvider {
  return {
    name,
    delivers: false,
    send: async () => {
      throw new Error("The scheduled send report is a dry run and must never deliver a message.");
    },
  };
}

function logOutcome(logger: Logger, outcome: SendOutcome): void {
  for (const item of outcome.items) {
    logger.info("Send dry-run item", {
      channel: item.channel,
      subjectId: item.subjectId,
      outcome: item.outcome,
      reason: item.reason === null ? null : redactAddresses(item.reason),
    });
  }
}

export async function runSendDryRun(deps: SendDryRunDeps): Promise<StepOutcome> {
  const logger = redactingLogger(deps.logger ?? consoleLogger);
  const env = deps.env ?? process.env;
  const send = deps.sendPendingFn ?? sendPending;

  return runStep(deps.pool, SEND_DRY_RUN_JOB, logger, async (): Promise<StepDetail> => {
    const posture = await sendingPosture(deps.pool);
    logger.info("Send dry-run: what is waiting", { ...posture, note: "nothing is sent by this job" });

    const base: StepDetail = {
      queuedMatches: posture.queuedMatches,
      approvedIntimations: posture.approvedIntimations,
      stuck: posture.stuck,
    };

    if (!isEmailConfigured(env)) {
      logger.warn("Send dry-run: gate evaluation skipped", { reason: "EMAIL_FROM_ADDRESS is not set" });
      return { ...base, gatesEvaluated: false, skipped: "email-not-configured" };
    }
    const sender = loadOutreachSender(env);
    if (sender === null) {
      logger.warn("Send dry-run: gate evaluation skipped", { reason: "no outreach sender identity is configured" });
      return { ...base, gatesEvaluated: false, skipped: "sender-identity-not-configured" };
    }

    // An invalid setting throws here and fails the step, loudly: configuration that is present but
    // wrong is not the same as configuration that is absent.
    const config = loadEmailConfig(env);
    const outcome = await send(deps.pool, refusingProvider(config.EMAIL_PROVIDER), config, sender, {
      operator: "scheduler:send-dry-run",
      dryRun: true,
      limit: REPORT_LIMIT,
      logger,
    });

    logOutcome(logger, outcome);
    const wouldSend = outcome.items.filter((item) => item.outcome === "would_send").length;
    logger.info("Send dry-run: summary", {
      considered: outcome.attempted,
      wouldSend,
      refused: outcome.refused,
      note: "refusals are the real compliance gates, evaluated and rolled back",
    });

    return { ...base, gatesEvaluated: true, considered: outcome.attempted, wouldSend, refused: outcome.refused };
  });
}
