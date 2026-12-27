/**
 * Silent failures, and nothing else.
 *
 * The operations snapshot already reports the loud things — a gate that is blocking outreach says
 * so, in words, in all three views. What it cannot report is the thing that stopped *without
 * saying so*: a poll that has quietly failed for a week, an email claimed and never settled, a
 * complaint rate drifting towards the line a mailbox provider will throttle you at. Scheduling
 * removed the person who used to notice by typing the command, so these are exactly the failures
 * that now have no witness.
 *
 * Narrow on purpose. Three checks, each answering "has something stopped working that nobody has
 * been told about?" — not a metrics system, not a dashboard, no new dependency.
 *
 * ── Three rules this file exists to keep ───────────────────────────────────────────────────────
 *
 * 1. **Severity is computed once.** A check returns a *status*; `severityFor` is the only function
 *    in the codebase that turns a health status into a `Severity`, and `runHealthChecks` is its
 *    only caller. The readout copies that value into the plain, business and technical wordings, so
 *    the plain view cannot be more reassuring than the technical one — not by discipline, by there
 *    being nowhere to write a different answer.
 *
 * 2. **A failed check is not an absent problem.** A check that throws, or cannot reach what it
 *    reads, reports `could_not_check` and severity `attention`. It never reports `ok`, and never
 *    disappears from the list. "I could not look" is information; omitting it is a lie by silence.
 *
 * 3. **No data is not zero.** A rate with nothing in its denominator is `no_data`, worded as such.
 *    "0% complaints" after sending nothing would be a number with no meaning and every appearance
 *    of one.
 *
 * ── EXTENSION POINT ─────────────────────────────────────────────────────────────────────────────
 *
 * `HEALTH_CHECKS` below is the whole list. Adding a check — a backup-age check is the one already
 * anticipated — means adding **one entry** to it: an `id`, a `label`, an `evaluate` that reads
 * whatever it reads and returns `{ status, facts }`, and a `describe` that words the result for the
 * three audiences. Nothing else changes. The operations snapshot, the three readouts, the
 * `npm run ops:health` exit code and the tests that pin shared severity all iterate this registry,
 * so a new entry is picked up by every one of them.
 */
import type { Pool } from "pg";
import { z } from "zod";
import { stuckDeliveries } from "@/lib/email/sender";
import { formatIssues } from "@/lib/env";
import { describeError } from "@/lib/jobs/heartbeat";
import type { ReadoutItem, ReadoutMode, Severity } from "@/lib/operations/readout";

// -----------------------------------------------------------------------------------------------
// Shapes
// -----------------------------------------------------------------------------------------------

/**
 * `no_data` and `could_not_check` are statuses in their own right, not flavours of `ok`:
 *   - `no_data`: the check ran and there was nothing to measure.
 *   - `could_not_check`: the check did not run to completion, so nothing is known.
 */
export type HealthStatus = "ok" | "attention" | "blocked" | "no_data" | "could_not_check";

export interface HealthFinding<F = unknown> {
  id: string;
  status: HealthStatus;
  /** Derived from `status` by `severityFor`, in `runHealthChecks`, and nowhere else. */
  severity: Severity;
  /** What the check found. Null exactly when the check could not run. */
  facts: F | null;
  /** Why the check could not run. Null otherwise. */
  error: string | null;
}

/** A finding whose facts are present, which is what `describe` is handed. */
export type ResolvedFinding<F> = HealthFinding<F> & { facts: F };

export interface HealthVerdict<F> {
  status: Exclude<HealthStatus, "could_not_check">;
  facts: F;
}

/** One audience's wording of a finding. Severity is deliberately not here: it is not wording. */
export type HealthWording = Omit<ReadoutItem, "id" | "severity">;

export interface HealthContext {
  pool: Pool;
  config: HealthConfig;
  now: Date;
}

export interface HealthCheck<F = unknown> {
  readonly id: string;
  /** What this check is, for the "could not check" wording. */
  readonly label: string;
  evaluate(context: HealthContext): Promise<HealthVerdict<F>>;
  /** Pure: facts in, three wordings out. Tested without a database. */
  describe(finding: ResolvedFinding<F>): Record<ReadoutMode, HealthWording>;
}

// -----------------------------------------------------------------------------------------------
// Severity and exit codes — each defined once
// -----------------------------------------------------------------------------------------------

/**
 * The single mapping from a health status to a severity.
 *
 * `could_not_check` is `attention`, not `ok`: a check that could not run cannot vouch for anything,
 * and a reader who sees green because the monitor itself was down has been misled. `no_data` is
 * `ok` because nothing is wrong — but its *wording* says there is nothing to measure, so the
 * severity never has to carry that.
 */
export function severityFor(status: HealthStatus): Severity {
  switch (status) {
    case "ok":
    case "no_data":
      return "ok";
    case "attention":
    case "could_not_check":
      return "attention";
    case "blocked":
      return "blocked";
  }
}

/**
 * Process exit codes for `npm run ops:health`, in the Nagios convention so any monitor already
 * understands them: 0 fine, 1 warning, 2 critical, 3 unknown.
 */
export const HEALTH_EXIT = { ok: 0, attention: 1, blocked: 2, couldNotCheck: 3 } as const;

/**
 * Worst finding wins, with "could not check" ranked above a known warning and below a known
 * blockage: if something is blocked that is the news, but if nothing is blocked and a check could
 * not run, "unknown" is more useful to a monitor than "warning".
 */
export function exitCodeFor(findings: readonly HealthFinding[]): number {
  if (findings.some((finding) => finding.status === "blocked")) return HEALTH_EXIT.blocked;
  if (findings.some((finding) => finding.status === "could_not_check")) return HEALTH_EXIT.couldNotCheck;
  if (findings.some((finding) => finding.status === "attention")) return HEALTH_EXIT.attention;
  return HEALTH_EXIT.ok;
}

// -----------------------------------------------------------------------------------------------
// Configuration
// -----------------------------------------------------------------------------------------------

export interface HealthConfig {
  /** A pollable source with no successful poll for longer than this is stale. */
  sourceStaleDays: number;
  /** A delivery still `sending` after this long is stuck. */
  stuckDeliveryMinutes: number;
  /** Look-back for the complaint and bounce rates. */
  complaintWindowDays: number;
  /** Bounce thresholds, as fractions. Defaults chosen here: Gmail publishes none for bounces. */
  bounceAttentionRate: number;
  bounceLimitRate: number;
}

/**
 * Gmail's published spam-rate guidance (support.google.com/a/answer/81126, checked 2026-11-03):
 * keep it below 0.10%, and never reach 0.30%. These are not configurable. They are another
 * party's limits, and a setting that let an operator loosen them would only make the check agree
 * with whoever turned it up.
 */
export const GMAIL_SPAM_RATE_RECOMMENDED = 0.001;
export const GMAIL_SPAM_RATE_LIMIT = 0.003;

const configSchema = z
  .object({
    HEALTH_SOURCE_STALE_DAYS: z.coerce.number().int().min(1).max(365).default(3),
    HEALTH_STUCK_DELIVERY_MINUTES: z.coerce.number().int().min(1).max(10_080).default(15),
    HEALTH_COMPLAINT_WINDOW_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    HEALTH_BOUNCE_ATTENTION_PERCENT: z.coerce.number().gt(0).lte(100).default(2),
    HEALTH_BOUNCE_LIMIT_PERCENT: z.coerce.number().gt(0).lte(100).default(5),
  })
  .refine((value) => value.HEALTH_BOUNCE_ATTENTION_PERCENT < value.HEALTH_BOUNCE_LIMIT_PERCENT, {
    message: "HEALTH_BOUNCE_ATTENTION_PERCENT must be below HEALTH_BOUNCE_LIMIT_PERCENT",
  });

/**
 * Invalid settings throw, like every other configuration loader here. An empty value counts as
 * unset: `.env.example` documents these with blank values, and a blank must not become zero.
 */
export function loadHealthConfig(source: Readonly<Record<string, string | undefined>> = process.env): HealthConfig {
  const present = Object.fromEntries(
    Object.entries(source).filter(([key, value]) => key.startsWith("HEALTH_") && (value ?? "").trim() !== ""),
  );
  const parsed = configSchema.safeParse(present);
  if (!parsed.success) throw new Error(`Invalid health configuration:\n${formatIssues(parsed.error)}`);
  return {
    sourceStaleDays: parsed.data.HEALTH_SOURCE_STALE_DAYS,
    stuckDeliveryMinutes: parsed.data.HEALTH_STUCK_DELIVERY_MINUTES,
    complaintWindowDays: parsed.data.HEALTH_COMPLAINT_WINDOW_DAYS,
    bounceAttentionRate: parsed.data.HEALTH_BOUNCE_ATTENTION_PERCENT / 100,
    bounceLimitRate: parsed.data.HEALTH_BOUNCE_LIMIT_PERCENT / 100,
  };
}

// -----------------------------------------------------------------------------------------------
// Small formatting helpers
// -----------------------------------------------------------------------------------------------

const pct = (rate: number, digits = 2): string => `${(rate * 100).toFixed(digits)}%`;
const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

// -----------------------------------------------------------------------------------------------
// Check 1 — a regulatory source that has stopped being polled
// -----------------------------------------------------------------------------------------------

interface SourceState {
  code: string;
  name: string;
  /** ISO timestamp of the last success, or null if it has never worked. */
  lastSuccessAt: string | null;
  /** Days since the last success; since registration if there has never been one. */
  ageDays: number;
  neverPolled: boolean;
  stale: boolean;
  lastError: string | null;
  consecutiveFailures: number;
}

interface FreshnessFacts {
  staleAfterDays: number;
  sources: SourceState[];
}

const staleSources = (facts: FreshnessFacts): SourceState[] => facts.sources.filter((source) => source.stale);

const sourceFreshness: HealthCheck<FreshnessFacts> = {
  id: "source-freshness",
  label: "Regulatory source freshness",

  async evaluate({ pool, config, now }) {
    // A scheduled poll writes a heartbeat; a manual `npm run regulatory -- --poll` sets
    // last_polled_at. Either is a successful poll, so the later of the two is what counts. A
    // failed *attempt* never counts: a job failing every night attempts every night.
    const { rows } = await pool.query<{
      code: string;
      name: string;
      last_success_at: string | null;
      age_days: string;
      last_error: string | null;
      consecutive_failures: string | null;
    }>(
      `SELECT s.code, s.name,
              to_char(greatest(s.last_polled_at, h.last_success_at) AT TIME ZONE 'UTC',
                      'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_success_at,
              round((extract(epoch FROM ($1::timestamptz
                       - coalesce(greatest(s.last_polled_at, h.last_success_at), s.created_at))) / 86400.0)::numeric, 1)::text
                AS age_days,
              h.last_error, h.consecutive_failures::text AS consecutive_failures
         FROM regulatory_sources s
         LEFT JOIN job_heartbeats h ON h.job_name = 'poll:' || s.code
        WHERE s.enabled AND s.api_base IS NOT NULL
        ORDER BY s.code`,
      [now.toISOString()],
    );

    const sources: SourceState[] = rows.map((row) => {
      const ageDays = Number(row.age_days);
      const failures = Number(row.consecutive_failures ?? 0);
      return {
        code: row.code,
        name: row.name,
        lastSuccessAt: row.last_success_at,
        ageDays,
        neverPolled: row.last_success_at === null,
        stale: ageDays > config.sourceStaleDays,
        // Only while it is still failing: after recovery the message describes the past.
        lastError: failures > 0 ? row.last_error : null,
        consecutiveFailures: failures,
      };
    });

    const facts: FreshnessFacts = { staleAfterDays: config.sourceStaleDays, sources };
    if (sources.length === 0) return { status: "no_data", facts };
    return { status: staleSources(facts).length > 0 ? "attention" : "ok", facts };
  },

  describe(finding) {
    const { staleAfterDays, sources } = finding.facts;
    const stale = staleSources(finding.facts);
    const n = stale.length;
    const ago = (source: SourceState): string =>
      source.neverPolled ? `never worked (registered ${source.ageDays} days ago)` : `last worked ${source.ageDays} days ago`;
    const rows = (mode: "plain" | "business"): Array<{ label: string; value: string }> =>
      sources.map((source) => ({
        label: mode === "plain" ? source.name : source.code,
        value: source.neverPolled ? "never" : `${source.ageDays} days ago`,
      }));

    if (finding.status === "no_data") {
      const none = "No rule source is set up to be checked automatically, so there is nothing to measure.";
      return {
        plain: { title: "No rule sources are being watched", detail: none, action: null, facts: [] },
        business: { title: "No pollable regulatory sources registered", detail: none, action: null, facts: [] },
        technical: {
          title: "source-freshness: no_data",
          detail: "No row in regulatory_sources has enabled AND api_base IS NOT NULL.",
          action: null,
          command: "npm run regulatory -- --sources",
          facts: [],
        },
      };
    }

    if (finding.status === "ok") {
      return {
        plain: {
          title: "New government rules are being picked up",
          detail: `The system looks for new rules every day, and every source has worked within the last ${staleAfterDays} ${plural(staleAfterDays, "day", "days")}.`,
          action: null,
          facts: rows("plain"),
        },
        business: {
          title: "Regulatory feeds current",
          detail: `${sources.length} pollable ${plural(sources.length, "source", "sources")}, each with a successful poll inside ${staleAfterDays} days.`,
          action: null,
          facts: rows("business"),
        },
        technical: {
          title: `source-freshness: 0/${sources.length} stale (> ${staleAfterDays}d)`,
          detail: sources.map((s) => `${s.code} age=${s.ageDays}d`).join("; "),
          action: null,
          command: "npm run ops:health",
          facts: sources.map((s) => ({ label: s.code, value: `age=${s.ageDays}d` })),
        },
      };
    }

    const names = stale.map((s) => s.name).join(", ");
    const technicalDetail = stale
      .map(
        (s) =>
          `${s.code}: ${ago(s)}; consecutive_failures=${s.consecutiveFailures}` +
          (s.lastError === null ? "" : `; last_error=${s.lastError}`),
      )
      .join(" | ");
    return {
      plain: {
        title: `${n} rule ${plural(n, "source hasn't", "sources haven't")} been checked in over ${staleAfterDays} days`,
        detail:
          `The system is meant to look for new government rules every day. ${stale.map((s) => `${s.name} ${ago(s)}`).join("; ")}. ` +
          "Until that works again, new rules could be missing and nothing would tell you.",
        action: "Ask your operations team to find out why the daily check stopped.",
        facts: rows("plain"),
      },
      business: {
        title: `Regulatory feeds stale: ${stale.map((s) => s.code).join(", ")}`,
        detail:
          `${names} — no successful poll within ${staleAfterDays} days. Rules published in the gap are not in the review queue, ` +
          "so a requirement may be raised without the rule that drives it. " +
          stale.filter((s) => s.lastError !== null).map((s) => `${s.code} last error: ${s.lastError}`).join(" "),
        action: "Find out why the scheduled poll is failing and restore it; a manual poll catches up the gap.",
        facts: rows("business"),
      },
      technical: {
        title: `source-freshness: ${n}/${sources.length} stale (> ${staleAfterDays}d)`,
        detail: technicalDetail,
        action: "Read the job's last error in job_heartbeats, fix the cause, then poll to close the gap.",
        command: `npm run regulatory -- --poll --source=${(stale[0] ?? sources[0])?.code ?? "<SOURCE_CODE>"}`,
        facts: sources.map((s) => ({
          label: s.code,
          value: `age=${s.ageDays}d stale=${s.stale} failures=${s.consecutiveFailures}`,
        })),
      },
    };
  },
};

// -----------------------------------------------------------------------------------------------
// Check 2 — an email claimed and never settled
// -----------------------------------------------------------------------------------------------

interface StuckFacts {
  thresholdMinutes: number;
  count: number;
  oldestMinutes: number;
  /** Delivery ids only. A recipient's address does not belong in a status display. */
  deliveryIds: string[];
}

const stuckDeliveriesCheck: HealthCheck<StuckFacts> = {
  id: "stuck-deliveries",
  label: "Deliveries stuck in sending",

  async evaluate({ pool, config }) {
    const stuck = await stuckDeliveries(pool, config.stuckDeliveryMinutes);
    const facts: StuckFacts = {
      thresholdMinutes: config.stuckDeliveryMinutes,
      count: stuck.length,
      oldestMinutes: stuck.reduce((oldest, row) => Math.max(oldest, row.minutesStuck), 0),
      deliveryIds: stuck.slice(0, 10).map((row) => row.id),
    };
    return { status: stuck.length > 0 ? "attention" : "ok", facts };
  },

  describe(finding) {
    const { count, thresholdMinutes, oldestMinutes, deliveryIds } = finding.facts;
    if (finding.status === "ok") {
      return {
        plain: {
          title: "No email is stuck halfway through sending",
          detail: "Every email the system started to send has either gone or been recorded as failed.",
          action: null,
          facts: [],
        },
        business: {
          title: "No unsettled deliveries",
          detail: `No delivery has been in 'sending' for more than ${thresholdMinutes} minutes.`,
          action: null,
          facts: [],
        },
        technical: {
          title: "stuck-deliveries: 0",
          detail: `No email_deliveries row with status='sending' older than ${thresholdMinutes}m.`,
          action: null,
          command: "npm run outreach:send -- --stuck",
          facts: [{ label: "threshold_minutes", value: String(thresholdMinutes) }],
        },
      };
    }
    return {
      plain: {
        title: `${count} ${plural(count, "email is", "emails are")} stuck partway through sending`,
        detail:
          "The system started sending but never found out whether it arrived. It will not try again by itself, " +
          "because sending the same email twice is worse than waiting. A person has to check with the email service and say which it was.",
        action: "Ask your operations team to check the stuck email and record whether it went.",
        facts: [{ label: "Stuck emails", value: String(count) }],
      },
      business: {
        title: `Unsettled deliveries: ${count} in 'sending' for over ${thresholdMinutes} min`,
        detail:
          `Oldest has been unsettled ${oldestMinutes} minutes. Whether each message left is unknown, and the one-live-delivery rule ` +
          "blocks a retry until a named person settles it — deliberately, since a blind retry risks a duplicate send to a real recipient.",
        action: "Check the provider's log for each, then settle it as delivered or lost with a written reason.",
        facts: [
          { label: "Unsettled", value: String(count) },
          { label: "Oldest (min)", value: String(oldestMinutes) },
        ],
      },
      technical: {
        title: `stuck-deliveries: ${count} (oldest ${oldestMinutes}m, threshold ${thresholdMinutes}m)`,
        detail: `email_deliveries.status='sending' past threshold. ids: ${deliveryIds.join(", ")}${count > deliveryIds.length ? ` (+${count - deliveryIds.length} more)` : ""}.`,
        action: "Confirm with the provider, then settle each: --settle=<id> --delivered|--lost --by --note.",
        command: "npm run outreach:send -- --stuck",
        facts: [
          { label: "count", value: String(count) },
          { label: "oldest_minutes", value: String(oldestMinutes) },
          { label: "threshold_minutes", value: String(thresholdMinutes) },
        ],
      },
    };
  },
};

// -----------------------------------------------------------------------------------------------
// Check 3 — spam complaints and hard bounces against the limit that gets a domain throttled
// -----------------------------------------------------------------------------------------------

interface ComplaintFacts {
  windowDays: number;
  /** Messages sent in the window. Zero means there is no rate. */
  sent: number;
  complaints: number;
  hardBounces: number;
  /** Null, not 0, when nothing was sent. */
  complaintRate: number | null;
  bounceRate: number | null;
  /** The rate a single complaint would be on this volume — why a small sample is noisy. */
  oneComplaintRate: number | null;
  driver: "complaints" | "bounces" | "both" | null;
  bounceAttentionRate: number;
  bounceLimitRate: number;
}

const SMALL_SAMPLE = 1000;

const complaintRate: HealthCheck<ComplaintFacts> = {
  id: "complaint-rate",
  label: "Spam-complaint and bounce rate",

  async evaluate({ pool, config, now }) {
    // The cohort is the messages sent in the window; a complaint or bounce counts if its
    // recipient is in that cohort. That ties numerator to denominator, so a suppression from an
    // unrelated source (a manual entry, an import) cannot inflate the rate of mail we sent.
    const { rows } = await pool.query<{ sent: string; complaints: string; hard_bounces: string }>(
      `WITH window_sent AS (
         SELECT recipient FROM email_deliveries
          WHERE status = 'sent'
            AND completed_at >= $1::timestamptz - make_interval(days => $2::int)
            AND completed_at <= $1::timestamptz
       )
       SELECT (SELECT count(*) FROM window_sent)::text AS sent,
              -- Two sources, counted once per address: what the provider reported, and what the
              -- suppression list says. The list alone misses a complaint about an address that
              -- was already suppressed for another reason, which keeps only its first reason.
              (SELECT count(DISTINCT x.email_normalized) FROM (
                  SELECT email_normalized FROM feedback_events WHERE kind = 'complaint'
                  UNION
                  SELECT email_normalized FROM email_suppressions WHERE reason = 'complaint'
                ) x WHERE x.email_normalized IN (SELECT recipient FROM window_sent))::text AS complaints,
              (SELECT count(DISTINCT x.email_normalized) FROM (
                  SELECT email_normalized FROM feedback_events WHERE kind = 'hard_bounce'
                  UNION
                  SELECT email_normalized FROM email_suppressions WHERE reason = 'hard_bounce'
                ) x WHERE x.email_normalized IN (SELECT recipient FROM window_sent))::text AS hard_bounces`,
      [now.toISOString(), config.complaintWindowDays],
    );

    const sent = Number(rows[0].sent);
    const complaints = Number(rows[0].complaints);
    const hardBounces = Number(rows[0].hard_bounces);
    const base = {
      windowDays: config.complaintWindowDays,
      sent,
      complaints,
      hardBounces,
      bounceAttentionRate: config.bounceAttentionRate,
      bounceLimitRate: config.bounceLimitRate,
    };

    // Nothing sent: no rate exists. Reporting 0% would be a number with no meaning.
    if (sent === 0) {
      return {
        status: "no_data",
        facts: { ...base, complaintRate: null, bounceRate: null, oneComplaintRate: null, driver: null },
      };
    }

    const cRate = complaints / sent;
    const bRate = hardBounces / sent;
    const complaintsBad = cRate >= GMAIL_SPAM_RATE_RECOMMENDED;
    const bouncesBad = bRate >= config.bounceAttentionRate;
    const facts: ComplaintFacts = {
      ...base,
      complaintRate: cRate,
      bounceRate: bRate,
      oneComplaintRate: 1 / sent,
      driver: complaintsBad && bouncesBad ? "both" : complaintsBad ? "complaints" : bouncesBad ? "bounces" : null,
    };
    const blocked = cRate >= GMAIL_SPAM_RATE_LIMIT || bRate >= config.bounceLimitRate;
    return { status: blocked ? "blocked" : complaintsBad || bouncesBad ? "attention" : "ok", facts };
  },

  describe(finding) {
    const f = finding.facts;
    const gmail = `Gmail asks senders to keep the spam rate under ${pct(GMAIL_SPAM_RATE_RECOMMENDED)} and never to reach ${pct(GMAIL_SPAM_RATE_LIMIT)}`;

    if (finding.status === "no_data") {
      const nothing = `No email has been sent in the last ${f.windowDays} days, so there is no complaint rate to report. This is not 0%: there is nothing to divide by.`;
      return {
        plain: {
          title: "No emails have gone out recently, so there is nothing to measure",
          detail: `${nothing} Once emails are sent we will watch how many people mark them as spam.`,
          action: null,
          facts: [],
        },
        business: { title: "Complaint rate: no data", detail: `${nothing} ${gmail}.`, action: null, facts: [] },
        technical: {
          title: "complaint-rate: no_data (sent=0)",
          detail: `${nothing} Window ${f.windowDays}d over email_deliveries.status='sent'.`,
          action: null,
          command: "npm run ops:health",
          facts: [{ label: "sent", value: "0" }, { label: "window_days", value: String(f.windowDays) }],
        },
      };
    }

    const cRate = f.complaintRate as number;
    const bRate = f.bounceRate as number;
    const noisy =
      f.sent < SMALL_SAMPLE
        ? ` On only ${f.sent} ${plural(f.sent, "message", "messages")}, a single complaint is ${pct(f.oneComplaintRate as number)}, so this rate swings widely.`
        : "";
    const counts = `${f.complaints} ${plural(f.complaints, "complaint", "complaints")} and ${f.hardBounces} hard ${plural(f.hardBounces, "bounce", "bounces")} from ${f.sent} ${plural(f.sent, "email", "emails")} sent in ${f.windowDays} days`;
    const driverPlain =
      f.driver === "bounces"
        ? "Too many emails are bouncing"
        : f.driver === "both"
          ? "Too many people are complaining and too many emails are bouncing"
          : "Too many people are marking our emails as spam";

    if (finding.status === "ok") {
      return {
        plain: {
          // A headline claiming "hardly anyone" from one email would be a claim the data cannot
          // support, so below a meaningful sample it says how little there is to go on.
          title:
            f.sent < SMALL_SAMPLE
              ? `No spam complaints so far, but only ${f.sent} ${plural(f.sent, "email has", "emails have")} gone out`
              : "Hardly anyone is marking our emails as spam",
          detail: `${f.complaints} of ${f.sent} ${plural(f.sent, "email was", "emails were")} reported as spam in the last ${f.windowDays} days. Gmail starts penalising senders at about 3 in 1,000.${noisy}`,
          action: null,
          facts: [{ label: "Marked as spam", value: `${f.complaints} of ${f.sent}` }],
        },
        business: {
          title: `Complaint rate ${pct(cRate)} — within Gmail's guidance`,
          detail: `${counts}: complaint rate ${pct(cRate)}, bounce rate ${pct(bRate)}. ${gmail}.${noisy}`,
          action: null,
          facts: [
            { label: "Complaint rate", value: pct(cRate) },
            { label: "Hard-bounce rate", value: pct(bRate) },
          ],
        },
        technical: {
          title: `complaint-rate: ${pct(cRate, 3)} complaints, ${pct(bRate, 3)} hard bounces (n=${f.sent})`,
          detail: `${counts}. Recommended < ${pct(GMAIL_SPAM_RATE_RECOMMENDED)}, limit ${pct(GMAIL_SPAM_RATE_LIMIT)} (support.google.com/a/answer/81126). Bounce thresholds ${pct(f.bounceAttentionRate)} / ${pct(f.bounceLimitRate)} are this system's own defaults, not a provider limit.${noisy}`,
          action: null,
          command: "npm run ops:health",
          facts: [
            { label: "sent", value: String(f.sent) },
            { label: "complaints", value: String(f.complaints) },
            { label: "hard_bounces", value: String(f.hardBounces) },
          ],
        },
      };
    }

    const stop = finding.status === "blocked";
    // Say what actually tripped it: an alert driven by bounces must not claim nobody complained.
    const spam = `${f.complaints} of ${f.sent} ${plural(f.sent, "email was", "emails were")} reported as spam`;
    const bounced = `${f.hardBounces} of ${f.sent} ${plural(f.sent, "email", "emails")} bounced for good`;
    const what =
      f.driver === "bounces"
        ? `${bounced} in the last ${f.windowDays} days (${spam}).`
        : f.driver === "both"
          ? `${spam} and ${bounced} in the last ${f.windowDays} days.`
          : `${spam} in the last ${f.windowDays} days.`;
    return {
      plain: {
        title: stop ? `${driverPlain} — stop sending` : `${driverPlain} — keep an eye on it`,
        detail: stop
          ? `${what} Past about 3 in 1,000 spam reports, Gmail starts sending our emails to spam or refusing them, and a damaged reputation is slow to repair.${noisy}`
          : `${what} That is higher than we like to see, though not yet at the point where a mailbox provider penalises us.${noisy}`,
        action: stop
          ? "Do not send more until your operations team has looked at who is complaining and why."
          : "Ask your operations team to look at who is complaining before sending more.",
        facts: [{ label: "Marked as spam", value: `${f.complaints} of ${f.sent}` }],
      },
      business: {
        title: stop
          ? `Complaint/bounce rate at the limit: ${pct(cRate)} complaints, ${pct(bRate)} bounces`
          : `Complaint/bounce rate elevated: ${pct(cRate)} complaints, ${pct(bRate)} bounces`,
        detail: `${counts}. ${gmail}. Bounce limits ${pct(f.bounceAttentionRate)} / ${pct(f.bounceLimitRate)} are this system's own defaults; Gmail publishes none for bounces.${noisy}`,
        action: stop
          ? "Pause outreach and review the audience: who complained, from which source, and whether consent was real."
          : "Review recent recipients before the next send.",
        facts: [
          { label: "Complaint rate", value: pct(cRate) },
          { label: "Hard-bounce rate", value: pct(bRate) },
          { label: "Messages sent", value: String(f.sent) },
        ],
      },
      technical: {
        title: `complaint-rate: ${pct(cRate, 3)} complaints, ${pct(bRate, 3)} hard bounces (n=${f.sent}) driver=${f.driver ?? "none"}`,
        detail: `${counts}. Gmail: recommended < ${pct(GMAIL_SPAM_RATE_RECOMMENDED)}, never >= ${pct(GMAIL_SPAM_RATE_LIMIT)}. Cohort = recipients of sent deliveries in window joined to email_suppressions(reason).${noisy}`,
        action: stop
          ? "Stop sending. Audit complaint sources in email_suppressions; check consent records and the sending list."
          : "Audit recent recipients and sources before the next run.",
        command: "npm run ops:health",
        facts: [
          { label: "sent", value: String(f.sent) },
          { label: "complaints", value: String(f.complaints) },
          { label: "hard_bounces", value: String(f.hardBounces) },
          { label: "complaint_rate", value: pct(cRate, 3) },
          { label: "bounce_rate", value: pct(bRate, 3) },
        ],
      },
    };
  },
};

// -----------------------------------------------------------------------------------------------
// The registry
// -----------------------------------------------------------------------------------------------

/**
 * EXTENSION POINT — every health check, in display order.
 *
 * Add a check by adding an entry here. The snapshot, the readouts, `npm run ops:health` and the
 * shared-severity tests all iterate this list; none of them names a check.
 *
 * A backup-age check, when it is added, is one more object in this array: `id: "backup-age"`, an
 * `evaluate` that finds the newest backup and returns `ok` / `attention` / `blocked` (or
 * `no_data` if no backup has ever been taken, never `ok`), and a `describe` for the three
 * audiences. It needs no change anywhere else.
 */
export const HEALTH_CHECKS: readonly HealthCheck[] = [sourceFreshness, stuckDeliveriesCheck, complaintRate] as readonly HealthCheck[];

// -----------------------------------------------------------------------------------------------
// Running and describing
// -----------------------------------------------------------------------------------------------

function assertUniqueIds(registry: readonly HealthCheck[]): void {
  const seen = new Set<string>();
  for (const check of registry) {
    if (seen.has(check.id)) throw new Error(`Two health checks share the id "${check.id}"; findings are keyed by id.`);
    seen.add(check.id);
  }
}

/**
 * Run every check. Never throws because of a check: one that fails is reported as
 * `could_not_check`, carrying its error, in its place in the list.
 */
export async function runHealthChecks(
  pool: Pool,
  config: HealthConfig,
  now: Date = new Date(),
  registry: readonly HealthCheck[] = HEALTH_CHECKS,
): Promise<HealthFinding[]> {
  assertUniqueIds(registry);
  const context: HealthContext = { pool, config, now };

  return Promise.all(
    registry.map(async (check): Promise<HealthFinding> => {
      try {
        const verdict = await check.evaluate(context);
        return {
          id: check.id,
          status: verdict.status,
          severity: severityFor(verdict.status),
          facts: verdict.facts,
          error: null,
        };
      } catch (error) {
        return {
          id: check.id,
          status: "could_not_check",
          severity: severityFor("could_not_check"),
          facts: null,
          error: describeError(error),
        };
      }
    }),
  );
}

/**
 * The three wordings of a finding.
 *
 * Two cases get generic wording instead of the check's own, and both say plainly that they are
 * generic: a check that could not run has no facts to describe, and a finding whose id is not in
 * the registry (a snapshot taken by a newer build) has no one to describe it. Neither is dropped.
 */
export function describeFinding(
  finding: HealthFinding,
  registry: readonly HealthCheck[] = HEALTH_CHECKS,
): Record<ReadoutMode, HealthWording> {
  const check = registry.find((candidate) => candidate.id === finding.id);

  if (finding.status === "could_not_check" || finding.facts === null) {
    const label = check?.label ?? finding.id;
    const why = finding.error ?? "no reason was recorded";
    const unknown = `The check "${label}" did not run to completion, so nothing is known about it. This is not a clean result.`;
    return {
      plain: {
        title: `Couldn't check: ${label}`,
        detail: `${unknown} Treat it as unknown rather than fine.`,
        action: "Ask your operations team to look into why the check failed.",
        facts: [],
      },
      business: {
        title: `Health check unavailable: ${label}`,
        detail: `${unknown} Error: ${why}`,
        action: "Restore the check; until then, verify this condition by hand.",
        facts: [],
      },
      technical: {
        title: `${finding.id}: could_not_check`,
        detail: `${unknown} Error: ${why}`,
        action: "Fix the underlying error, then re-run.",
        command: "npm run ops:health",
        facts: [{ label: "error", value: why }],
      },
    };
  }

  if (check === undefined) {
    const generic = `Finding "${finding.id}" (status ${finding.status}) came from a check this build does not know, so it cannot be worded properly.`;
    return {
      plain: { title: `Unrecognised check: ${finding.id}`, detail: generic, action: null, facts: [] },
      business: { title: `Unrecognised check: ${finding.id}`, detail: generic, action: null, facts: [] },
      technical: { title: `${finding.id}: ${finding.status}`, detail: generic, action: null, facts: [] },
    };
  }

  // A check's wording is code like any other, and a bug in it must not take the operations page
  // down or make the finding disappear. The severity is not in the wording, so it survives
  // untouched; what replaces the words says plainly that the words failed.
  try {
    return check.describe(finding as ResolvedFinding<unknown>);
  } catch (error) {
    const why = describeError(error);
    const failed = `The "${check.label}" check produced a result (${finding.status}) but its description could not be written: ${why}`;
    return {
      plain: { title: `Something needs a look: ${check.label}`, detail: failed, action: "Ask your operations team to look into it.", facts: [] },
      business: { title: `Health finding could not be described: ${check.label}`, detail: failed, action: "Report this as a defect in the health check.", facts: [] },
      technical: {
        title: `${finding.id}: ${finding.status} (describe failed)`,
        detail: failed,
        action: "Fix describe() for this check; the finding and its severity are unaffected.",
        command: "npm run ops:health",
        facts: [{ label: "describe_error", value: why }],
      },
    };
  }
}
