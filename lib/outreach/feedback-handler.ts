/**
 * HTTP for the bounce/complaint webhook: POST /api/outreach/feedback/<provider>.
 *
 * Authentication is layered, because a forged event here suppresses a real contractor — a denial of
 * service against the sender's own pipeline:
 *
 *   1. **A shared secret on every request** (`OUTREACH_WEBHOOK_SECRET`, header `x-webhook-secret` or
 *      `?secret=`), compared in constant time. Without it configured the endpoint is disabled (503)
 *      rather than open.
 *   2. **Resend/Svix signature**, when `OUTREACH_WEBHOOK_SIGNING_SECRET` is set: HMAC-SHA256 over
 *      `<svix-id>.<svix-timestamp>.<body>`, with a five-minute timestamp window against replay.
 *
*   3. **SNS message signature** for the `ses` provider: the message is verified against the
 *      certificate SNS signed it with (`lib/outreach/sns-signature.ts`), which proves it came from
 *      SNS rather than from whoever learned the URL. Set `OUTREACH_SNS_VERIFY=off` only to terminate
 *      SNS somewhere that already verifies it.
 *
 * An SNS `SubscriptionConfirmation` is acknowledged and its `SubscribeURL` logged, never fetched:
 * following an attacker-supplied URL from an unauthenticated request is exactly the server-side
 * request forgery this endpoint must not perform.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { consoleLogger, type Logger } from "@/lib/logger";
import { ingestFeedback, isFeedbackProvider, parseFeedback, FeedbackParseError } from "@/lib/outreach/feedback";
import { verifySnsSignature, type SnsMessage, type VerifyOptions } from "@/lib/outreach/sns-signature";

const SIGNATURE_TOLERANCE_SECONDS = 300;

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  // timingSafeEqual requires equal lengths; comparing the lengths first leaks only the length.
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Svix (used by Resend): `v1,<base64>` over `<id>.<timestamp>.<body>`, key is `whsec_<base64>`. */
export function verifySvixSignature(
  headers: Headers,
  body: string,
  signingSecret: string,
  now: number = Date.now(),
): { ok: true } | { ok: false; reason: string } {
  const id = headers.get("svix-id");
  const timestamp = headers.get("svix-timestamp");
  const signature = headers.get("svix-signature");
  if (!id || !timestamp || !signature) return { ok: false, reason: "missing svix-id/svix-timestamp/svix-signature" };

  const age = Math.abs(now / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > SIGNATURE_TOLERANCE_SECONDS) return { ok: false, reason: "timestamp outside the replay window" };

  const key = Buffer.from(signingSecret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  // The header may carry several space-separated versioned signatures; any v1 match is enough.
  const provided = signature.split(" ").flatMap((part) => (part.startsWith("v1,") ? [part.slice(3)] : []));
  return provided.some((candidate) => constantTimeEquals(candidate, expected))
    ? { ok: true }
    : { ok: false, reason: "signature does not match" };
}

export interface FeedbackHandlerDeps {
  pool: Pool;
  env?: Record<string, string | undefined>;
  logger?: Logger;
  now?: number;
  /** Injected in tests so the suite never fetches a certificate over the network. */
  snsVerifyOptions?: VerifyOptions;
}

export async function handleFeedbackWebhook(
  request: Request,
  provider: string,
  deps: FeedbackHandlerDeps,
): Promise<Response> {
  const env = deps.env ?? process.env;
  const logger = deps.logger ?? consoleLogger;
  const json = (status: number, payload: Record<string, unknown>) =>
    new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

  if (!isFeedbackProvider(provider)) return json(404, { error: "unknown provider" });

  const secret = env.OUTREACH_WEBHOOK_SECRET?.trim();
  if (!secret) {
    logger.warn("Feedback webhook is disabled: OUTREACH_WEBHOOK_SECRET is not set", { provider });
    return json(503, { error: "webhook not configured" });
  }

  const url = new URL(request.url);
  const presented = request.headers.get("x-webhook-secret") ?? url.searchParams.get("secret") ?? "";
  if (!constantTimeEquals(presented, secret)) {
    logger.warn("Feedback webhook rejected: bad secret", { provider });
    return json(401, { error: "unauthorised" });
  }

  const body = await request.text();
  const signingSecret = env.OUTREACH_WEBHOOK_SIGNING_SECRET?.trim();
  if (provider === "resend" && signingSecret) {
    const verified = verifySvixSignature(request.headers, body, signingSecret, deps.now);
    if (!verified.ok) {
      logger.warn("Feedback webhook rejected: bad signature", { provider, reason: verified.reason });
      return json(401, { error: "invalid signature" });
    }
  }

  // SES delivers through SNS, whose signature is the only proof the message is genuinely Amazon's.
  if (provider === "ses" && env.OUTREACH_SNS_VERIFY?.trim().toLowerCase() !== "off") {
    let message: SnsMessage;
    try {
      message = JSON.parse(body) as SnsMessage;
    } catch {
      return json(400, { error: "unparsable payload", reason: "body is not JSON" });
    }
    const verified = await verifySnsSignature(message, { now: deps.now, ...deps.snsVerifyOptions });
    if (!verified.ok) {
      logger.warn("Feedback webhook rejected: bad SNS signature", { provider, reason: verified.reason });
      return json(401, { error: "invalid signature", reason: verified.reason });
    }
  }

  let parsed;
  try {
    parsed = parseFeedback(provider, JSON.parse(body));
  } catch (error) {
    const reason = error instanceof FeedbackParseError || error instanceof SyntaxError ? error.message : String(error);
    logger.warn("Feedback webhook payload could not be parsed", { provider, reason });
    return json(400, { error: "unparsable payload", reason });
  }

  if (parsed.subscribeUrl) {
    logger.warn("SNS subscription confirmation received; confirm it from the AWS console (not fetched here)", {
      provider,
      subscribeUrl: parsed.subscribeUrl,
    });
  }

  const { suppressed } = await ingestFeedback(deps.pool, provider, parsed.events);
  if (suppressed.length > 0) logger.info("Suppressed addresses from provider feedback", { provider, count: suppressed.length });
  return json(200, { suppressed: suppressed.length, ignored: parsed.ignored });
}
