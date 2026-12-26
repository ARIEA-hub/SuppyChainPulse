/**
 * One set of facts, told three ways.
 *
 * The three audiences differ in vocabulary and in how much they are shown, **not** in what is true.
 * A blocker is a blocker in all three: the plain view never says "all good" about something the
 * technical view calls blocked. That rule is what makes the simple view trustworthy rather than
 * merely comforting, and it is pinned by tests.
 *
 *   plain      — no jargon. What is happening, what it means, what to do next. The controls a
 *                non-specialist actually needs, and nothing that could be misread into a bad action.
 *   business   — the same items in finance and industry terms, with the numbers behind them.
 *                Same control set as plain: the difference is literacy, not authority.
 *   technical  — everything: identifiers, thresholds, model names, table and column names, the exact
 *                command for each action.
 *
 * This is a pure function of the snapshot, so every rule here is tested without a database.
 */
import { describeFinding, HEALTH_CHECKS, type HealthCheck, type HealthFinding } from "@/lib/operations/health";
import type { OperationsSnapshot } from "@/lib/operations/snapshot";

export type ReadoutMode = "plain" | "business" | "technical";

export const READOUT_MODES: readonly ReadoutMode[] = ["plain", "business", "technical"];

export function isReadoutMode(value: unknown): value is ReadoutMode {
  return typeof value === "string" && (READOUT_MODES as readonly string[]).includes(value);
}

/**
 * `blocked` stops outreach entirely, `attention` needs a person but is not stopping anything right
 * now, `ok` needs nothing. Severity is computed once and shared by all three modes.
 */
export type Severity = "ok" | "attention" | "blocked";

export interface ReadoutItem {
  id: string;
  severity: Severity;
  /** Headline, in this mode's vocabulary. */
  title: string;
  /** One or two sentences of explanation. */
  detail: string;
  /** What a person should do about it, if anything. */
  action: string | null;
  /** The exact command, technical mode only: a plain-mode reader should not be handed a shell. */
  command?: string;
  /** Supporting figures. Plain mode gets few; technical mode gets all of them. */
  facts: Array<{ label: string; value: string }>;
}

export interface Readout {
  mode: ReadoutMode;
  headline: string;
  summary: string;
  items: ReadoutItem[];
}

const SEVERITY_RANK: Record<Severity, number> = { blocked: 0, attention: 1, ok: 2 };

function pct(part: number, whole: number): string {
  if (whole === 0) return "0%";
  return `${Math.round((part / whole) * 100)}%`;
}

/**
 * Build all three readouts from one snapshot. Returning them together makes the shared-severity
 * rule structural: each item is computed once, then worded three times.
 */
export function buildReadouts(
  snapshot: OperationsSnapshot,
  healthRegistry: readonly HealthCheck[] = HEALTH_CHECKS,
): Record<ReadoutMode, Readout> {
  const items = buildItems(snapshot, healthRegistry);
  const blocked = items.filter((item) => item.plain.severity === "blocked").length;
  const attention = items.filter((item) => item.plain.severity === "attention").length;

  const modes = {} as Record<ReadoutMode, Readout>;
  for (const mode of READOUT_MODES) {
    const rendered = items
      .map((item) => ({ ...item[mode], id: item.id, severity: item[mode].severity }))
      .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
    modes[mode] = {
      mode,
      headline: headlineFor(mode, blocked, attention, snapshot),
      summary: summaryFor(mode, blocked, attention, snapshot),
      items: rendered,
    };
  }
  return modes;
}

function headlineFor(mode: ReadoutMode, blocked: number, attention: number, snapshot: OperationsSnapshot): string {
  if (blocked > 0) {
    return mode === "plain"
      ? `Nothing can be sent yet — ${blocked} thing${blocked === 1 ? "" : "s"} to fix`
      : mode === "business"
        ? `Outreach halted: ${blocked} blocking condition${blocked === 1 ? "" : "s"}`
        : `BLOCKED — ${blocked} blocking, ${attention} needing attention`;
  }
  if (attention > 0) {
    return mode === "plain"
      ? `Running, but ${attention} thing${attention === 1 ? "" : "s"} need${attention === 1 ? "s" : ""} a look`
      : mode === "business"
        ? `Operational with ${attention} open item${attention === 1 ? "" : "s"}`
        : `OK — ${attention} item${attention === 1 ? "" : "s"} needing attention`;
  }
  return mode === "plain"
    ? "Everything is working"
    : mode === "business"
      ? "All gates clear"
      : `OK — ${snapshot.matches.total} matches, space ${snapshot.activeSpace.model}`;
}

function summaryFor(mode: ReadoutMode, blocked: number, attention: number, snapshot: OperationsSnapshot): string {
  const m = snapshot.matches;
  if (mode === "plain") {
    return `We found ${m.total} possible ${m.total === 1 ? "company" : "companies"} to contact. ${m.outreachQueued} ${m.outreachQueued === 1 ? "is" : "are"} ready to go, and ${m.detected} ${m.detected === 1 ? "is" : "are"} still being checked.`;
  }
  if (mode === "business") {
    return `${m.total} matched opportunities: ${m.outreachQueued} queued for outreach, ${m.detected} pending checks, ${m.heldForVerification} held for specialisation review. ${m.highPriority} scored high priority.`;
  }
  return `matches=${m.total} detected=${m.detected} queued=${m.outreachQueued} sent=${m.outreachSent} suppressed=${m.suppressed} held=${m.heldForVerification} outside_space=${m.outsideActiveSpace} awaiting_verification=${m.awaitingVerification}`;
}

interface TriItem {
  id: string;
  plain: Omit<ReadoutItem, "id">;
  business: Omit<ReadoutItem, "id">;
  technical: Omit<ReadoutItem, "id">;
}

function buildItems(snapshot: OperationsSnapshot, healthRegistry: readonly HealthCheck[]): TriItem[] {
  return [
    screeningItem(snapshot),
    senderItem(snapshot),
    verificationItem(snapshot),
    calibrationItem(snapshot),
    spaceItem(snapshot),
    hazardItem(snapshot),
    // One item per registered health check. Adding a check to the registry adds an item here
    // without this list changing.
    ...snapshot.health.map((finding) => healthItem(finding, healthRegistry)),
  ];
}

/**
 * A silent-failure finding, worded three ways.
 *
 * `severity` is copied from the finding, where `severityFor` decided it once. It is deliberately
 * not recomputed from the wording or the facts here, so the three modes have nowhere to disagree.
 */
function healthItem(finding: HealthFinding, healthRegistry: readonly HealthCheck[]): TriItem {
  const wording = describeFinding(finding, healthRegistry);
  const severity: Severity = finding.severity;
  return {
    id: finding.id,
    plain: { severity, ...wording.plain },
    business: { severity, ...wording.business },
    technical: { severity, ...wording.technical },
  };
}

function screeningItem(snapshot: OperationsSnapshot): TriItem {
  const s = snapshot.screening;
  const noLists = s.lists.length === 0;
  const unscreened = s.neverScreened > 0;
  const lapsed = s.lapsed > 0;
  const severity: Severity = noLists || unscreened || lapsed ? "blocked" : s.reviewContractors > 0 ? "attention" : "ok";

  return {
    id: "screening",
    plain: {
      severity,
      title: noLists
        ? "The sanctions check list has not been loaded"
        : unscreened
          ? `${s.neverScreened} ${s.neverScreened === 1 ? "company has" : "companies have"} not been checked yet`
          : lapsed
            ? `${s.lapsed} ${s.lapsed === 1 ? "company's check has" : "companies' checks have"} expired`
            : "Everyone has passed the sanctions check",
      detail: noLists
        ? "By law we must check every company against government lists of people and businesses nobody is allowed to trade with. That list is not loaded, so no one can be contacted."
        : unscreened
          ? "Some companies have not been checked against the government lists yet. They cannot be contacted until they are."
          : lapsed
            ? "A newer government list was loaded, or the last check is too old. These companies must be checked again before anyone can contact them."
            : `All ${s.clearedContractors} ${s.clearedContractors === 1 ? "company has" : "companies have"} been checked and cleared.`,
      action: noLists || unscreened || lapsed ? "Ask your operations team to run the check." : null,
      // With no list loaded, a "cleared" count is the most misleading number on the page: it was
      // checked against nothing. Say that, rather than showing a reassuring 7.
      facts: noLists
        ? [
            { label: "Checked against the government list", value: "None of them" },
            { label: "Companies on file", value: String(s.activeContractors) },
          ]
        : [
            { label: "Checked and cleared", value: String(s.clearedContractors) },
            { label: "Not checked yet", value: String(s.neverScreened) },
            { label: "Needs a human decision", value: String(s.reviewContractors) },
          ],
    },
    business: {
      severity,
      title: noLists
        ? "Denied-party screening: no list loaded"
        : unscreened
          ? `Denied-party screening: ${s.neverScreened} unscreened`
          : "Denied-party screening: current",
      detail: noLists
        ? "Sanctions exposure is strict liability — intent is no defence. With no OFAC, EU or UK list cached, the gate clears nobody and all outreach is halted."
        : `${s.clearedContractors} cleared, ${s.blockedContractors} blocked, ${s.reviewContractors} in review. ${s.staleLists.length} of ${s.lists.length} cached lists are stale.`,
      action: noLists || unscreened ? "Load the denied-party lists, then re-screen the book." : null,
      facts: [
        { label: "Cleared", value: `${s.clearedContractors} of ${s.activeContractors}` },
        { label: "Blocked", value: String(s.blockedContractors) },
        { label: "In review", value: String(s.reviewContractors) },
        { label: "Lists cached", value: String(s.lists.length) },
      ],
    },
    technical: {
      severity,
      title: `contractor_screening_ok: ${s.clearedContractors}/${s.activeContractors} pass`,
      detail: `Fail-closed gate (0008). never_screened=${s.neverScreened} lapsed=${s.lapsed} blocked=${s.blockedContractors} review=${s.reviewContractors}. Snapshots loaded: ${s.lists.length}${s.staleLists.length > 0 ? `, stale: ${s.staleLists.join(", ")}` : ""}. A new snapshot invalidates every earlier clear result.`,
      action: noLists ? "Populate cached_denied_parties from the ingestion spec, then re-screen." : unscreened ? "Re-screen the unscreened contractors." : null,
      command: "npm run compliance:screen -- --stale",
      facts: [
        { label: "cleared", value: `${s.clearedContractors}` },
        { label: "never_screened", value: `${s.neverScreened}` },
        { label: "blocked", value: `${s.blockedContractors}` },
        { label: "review", value: `${s.reviewContractors}` },
        { label: "snapshots", value: `${s.lists.length}` },
        { label: "stale_lists", value: s.staleLists.join(", ") || "none" },
      ],
    },
  };
}

function senderItem(snapshot: OperationsSnapshot): TriItem {
  const ok = snapshot.outreach.senderConfigured;
  const severity: Severity = ok ? "ok" : "blocked";
  return {
    id: "sender",
    plain: {
      severity,
      title: ok ? "Email details are set up" : "No sender details, so no email can go out",
      detail: ok
        ? "Emails have a return address and a postal address, which the law requires."
        : "Every marketing email must carry the sender's legal name, a real postal address and a way to unsubscribe. Those are not filled in, so nothing is drafted or sent.",
      action: ok ? null : "Ask whoever set up the system to add the company's legal name and postal address.",
      facts: [{ label: "Unsubscribed addresses", value: String(snapshot.outreach.suppressedAddresses) }],
    },
    business: {
      severity,
      title: ok ? "Sender identity configured" : "Sender identity missing — CAN-SPAM blocker",
      detail: ok
        ? "Legal name, postal address and unsubscribe base URL are present; copy generation is enabled."
        : "CAN-SPAM requires a physical postal address and a working opt-out in every commercial message. Without them the matcher generates no copy at all, which also avoids paying for drafts that could never be sent.",
      action: ok ? null : "Configure the sender identity before any campaign.",
      facts: [
        { label: "Suppression list", value: String(snapshot.outreach.suppressedAddresses) },
        { label: "Consent records", value: String(snapshot.outreach.consentRecords) },
      ],
    },
    technical: {
      severity,
      title: ok ? "outreachSender: configured" : "outreachSender: null — copy generation skipped",
      detail: ok
        ? "OUTREACH_SENDER_LEGAL_NAME, OUTREACH_SENDER_POSTAL_ADDRESS and OUTREACH_PUBLIC_BASE_URL are set; enforce_outreach_compliance will accept queued rows carrying a valid token."
        : "OUTREACH_SENDER_LEGAL_NAME / OUTREACH_SENDER_POSTAL_ADDRESS / OUTREACH_PUBLIC_BASE_URL unset. Matches stay 'detected' with heldNoSender; no outreach-model spend.",
      action: ok ? null : "Set the three OUTREACH_SENDER_* variables.",
      command: ok ? undefined : "# .env: OUTREACH_SENDER_LEGAL_NAME, OUTREACH_SENDER_POSTAL_ADDRESS, OUTREACH_PUBLIC_BASE_URL",
      facts: [
        { label: "email_suppressions", value: String(snapshot.outreach.suppressedAddresses) },
        { label: "consent_records", value: String(snapshot.outreach.consentRecords) },
      ],
    },
  };
}

function verificationItem(snapshot: OperationsSnapshot): TriItem {
  const m = snapshot.matches;
  const severity: Severity = m.awaitingVerification > 0 ? "attention" : "ok";
  return {
    id: "verification",
    plain: {
      severity,
      title:
        m.awaitingVerification === 0
          ? "No companies are waiting to be double-checked"
          : `${m.awaitingVerification} ${m.awaitingVerification === 1 ? "company is" : "companies are"} waiting to be double-checked`,
      detail:
        m.heldForVerification > 0
          ? `${m.heldForVerification} of them looked like a very good match, but the company describes home or consumer work rather than industrial work, so we hold them back rather than contacting them by mistake.`
          : "These are borderline matches. We check them before contacting anyone.",
      action: m.awaitingVerification > 0 ? "Nothing needed from you — the check runs on its own." : null,
      facts: [
        { label: "Waiting", value: String(m.awaitingVerification) },
        { label: "Held back despite a high score", value: String(m.heldForVerification) },
      ],
    },
    business: {
      severity,
      title: `Verification queue: ${m.awaitingVerification} pending`,
      detail: `${m.secondaryNiche} in the secondary-niche band plus ${m.heldForVerification} high scorers held on a residential or consumer capability marker. Calibration put the three worst such false positives at 0.93 to 0.94 — above the dispatch threshold — so score alone cannot separate them.`,
      action: m.awaitingVerification > 0 ? "Run the verification pass; roughly $0.0001 per match." : null,
      facts: [
        { label: "Pending", value: String(m.awaitingVerification) },
        { label: "Held above threshold", value: String(m.heldForVerification) },
        { label: "Secondary niche", value: String(m.secondaryNiche) },
      ],
    },
    technical: {
      severity,
      title: `pending_secondary_verifications: ${m.awaitingVerification}`,
      detail: `match_status='detected' AND (match_tier='secondary_niche' OR held_for_verification). Held rows ordered first. Batch API, Haiku, strict tool, custom_id = match id. A 'qualified' verdict releases a hold on the next matcher run.`,
      action: m.awaitingVerification > 0 ? "Run the verification worker." : null,
      command: "npm run worker:secondary-verification",
      facts: [
        { label: "awaiting_verification", value: String(m.awaitingVerification) },
        { label: "held_for_verification", value: String(m.heldForVerification) },
        { label: "secondary_niche", value: String(m.secondaryNiche) },
        { label: "high_priority", value: String(m.highPriority) },
      ],
    },
  };
}

function calibrationItem(snapshot: OperationsSnapshot): TriItem {
  const c = snapshot.calibration;
  const severity: Severity = c.status === "unvalidated" ? "attention" : c.status === "drifted" ? "blocked" : "ok";
  const approvedBy = c.active?.approvedBy ?? "nobody";
  return {
    id: "calibration",
    plain: {
      severity,
      title:
        c.status === "aligned"
          ? "The matching accuracy has been checked"
          : c.status === "drifted"
            ? "The matching setting does not match what was approved"
            : "The matching accuracy has not been checked yet",
      detail:
        c.status === "aligned"
          ? `Someone tested how well the matching works against known-correct examples and approved the setting in use. Approved by ${approvedBy}.`
          : c.status === "drifted"
            ? "The setting that decides who gets contacted was changed without going through approval. Matching may not behave the way anyone signed off on."
            : "Nobody has tested how accurate the matching is, so we cannot say how often it is right.",
      action: c.status === "aligned" ? null : "Ask the technical team to review the matching settings.",
      facts: [{ label: "Approved by", value: approvedBy }],
    },
    business: {
      severity,
      title:
        c.status === "aligned"
          ? `Threshold validated and approved (F1 ${c.active?.configuredF1 ?? "?"})`
          : c.status === "drifted"
            ? "Threshold drift: configuration differs from the approved calibration"
            : "Threshold unvalidated: no approved calibration",
      detail:
        c.status === "aligned"
          ? `Operating threshold ${c.configuredThreshold}, approved by ${approvedBy}, measured on ${c.active?.pairs ?? 0} labelled pairs.`
          : c.status === "drifted"
            ? `In force: ${c.configuredThreshold}. Approved: ${c.active?.configuredThreshold}. Matching is not running on what was signed off.`
            : "No calibration has been approved, so precision and recall of the current threshold are unknown.",
      action: c.status === "aligned" ? null : "Reconcile the configured threshold with the ledger.",
      facts: [
        { label: "In force", value: String(c.configuredThreshold) },
        { label: "Approved", value: c.active ? String(c.active.configuredThreshold) : "none" },
        { label: "F1", value: c.active ? String(c.active.configuredF1) : "unmeasured" },
      ],
    },
    technical: {
      severity,
      title: `calibration: ${c.status}`,
      detail: `VECTOR_MATCH_THRESHOLD=${c.configuredThreshold}; active calibration ${c.active?.id ?? "none"}${c.active ? ` approved_by=${c.active.approvedBy} f1=${c.active.configuredF1} optimum=${c.active.optimumThreshold} verdict=${c.active.verdict} pairs=${c.active.pairs}` : ""}. Space ${snapshot.activeSpace.model}@${snapshot.activeSpace.canonicalWeight}.`,
      action: c.status === "aligned" ? null : "Inspect the ledger and reconcile.",
      command: "npm run calibrations",
      facts: [
        { label: "status", value: c.status },
        { label: "configured", value: String(c.configuredThreshold) },
        { label: "calibration_id", value: c.active?.id ?? "none" },
        { label: "approved_by", value: c.active?.approvedBy ?? "none" },
      ],
    },
  };
}

function spaceItem(snapshot: OperationsSnapshot): TriItem {
  const m = snapshot.matches;
  const stale = m.outsideActiveSpace;
  const severity: Severity = stale > 0 ? "attention" : "ok";
  return {
    id: "embedding-space",
    plain: {
      severity,
      title: stale === 0 ? "All match scores are up to date" : `${stale} old match ${stale === 1 ? "score is" : "scores are"} out of date`,
      detail:
        stale === 0
          ? "Every score was calculated the same way, so they can be compared with each other."
          : "The way matches are scored was changed. These older scores were worked out the old way, so they cannot be compared with the new ones.",
      action: stale > 0 ? "Ask the technical team to re-run matching for those." : null,
      facts: [{ label: "Out of date", value: `${stale} of ${m.total}` }],
    },
    business: {
      severity,
      title: stale === 0 ? "Scores comparable across the book" : `${stale} matches scored in a superseded space`,
      detail:
        stale === 0
          ? `All ${m.total} matches were scored in the active embedding space.`
          : `${pct(stale, m.total)} of matches carry scores from a different embedding model or weighting. Those numbers are not comparable with current ones and should not be ranked against them.`,
      action: stale > 0 ? "Re-run the pipeline for the affected signals." : null,
      facts: [
        { label: "Outside active space", value: String(stale) },
        { label: "Total matches", value: String(m.total) },
      ],
    },
    technical: {
      severity,
      title: `matches_outside_space: ${stale}`,
      detail: `Active space ${snapshot.activeSpace.model}@${snapshot.activeSpace.canonicalWeight} (0014). NULL embedding_model means the row predates the stamp: unknown space, treated as stale. Cosine is only meaningful within one space.`,
      action: stale > 0 ? "Re-run the pipeline for affected signals, or accept them as historical." : null,
      command: "npm run pipeline:run -- <signal-uuid>",
      facts: [
        { label: "outside_active_space", value: String(stale) },
        { label: "total", value: String(m.total) },
        { label: "active_model", value: snapshot.activeSpace.model },
        { label: "canonical_weight", value: String(snapshot.activeSpace.canonicalWeight) },
      ],
    },
  };
}

function hazardItem(snapshot: OperationsSnapshot): TriItem {
  const h = snapshot.hazards;
  const unassessed = h.lanesTotal - h.lanesWithGeometry;
  const severity: Severity = h.lanesFlagged > 0 ? "attention" : unassessed > 0 ? "attention" : "ok";
  return {
    id: "hazards",
    plain: {
      severity,
      title:
        h.lanesFlagged > 0
          ? `${h.lanesFlagged} shipping ${h.lanesFlagged === 1 ? "route goes" : "routes go"} through a risky area`
          : unassessed > 0
            ? `${unassessed} shipping ${unassessed === 1 ? "route has" : "routes have"} not been mapped`
            : "No shipping routes are affected by danger zones",
      detail:
        h.lanesFlagged > 0
          ? "Some routes pass through areas flagged as dangerous, such as conflict zones."
          : unassessed > 0
            ? "We do not know the exact path these routes take, so we cannot tell whether they pass through dangerous areas. Unknown is not the same as safe."
            : "Every mapped route avoids the danger zones currently on file.",
      action: unassessed > 0 ? "Ask the logistics team to map the remaining routes." : null,
      facts: [
        { label: "Danger zones on file", value: String(h.activeZones) },
        { label: "Routes not mapped", value: String(unassessed) },
      ],
    },
    business: {
      severity,
      title:
        h.lanesFlagged > 0
          ? `${h.lanesFlagged} lanes intersect an active hazard zone`
          : unassessed > 0
            ? `${unassessed} of ${h.lanesTotal} lanes unassessed`
            : "No lane exposure to active hazard zones",
      detail: `${h.activeZones} active zones on file; ${h.nodesInZone} trade nodes sit inside one. A lane with no mapped path is reported unassessed rather than clear — exposure unknown, not zero.`,
      action: unassessed > 0 ? "Source lane geometry to make the exposure assessable." : null,
      facts: [
        { label: "Active zones", value: String(h.activeZones) },
        { label: "Lanes flagged", value: String(h.lanesFlagged) },
        { label: "Lanes unassessed", value: `${unassessed} of ${h.lanesTotal}` },
        { label: "Nodes in a zone", value: String(h.nodesInZone) },
      ],
    },
    technical: {
      severity,
      title: `hazard exposure: ${h.lanesFlagged} flagged, ${unassessed} unassessed`,
      detail: `active_geographic_hazard_zones=${h.activeZones}; trade_lane_hazard_flags uses NOT ST_Intersects on geography (ST_Disjoint is geometry-only and unindexed). path_geom IS NULL yields hazard_type='unassessed'.`,
      action: unassessed > 0 ? "Populate trade_lanes.path_geom." : null,
      command: "SELECT * FROM trade_lane_hazard_flags WHERE hazard_type <> 'unassessed';",
      facts: [
        { label: "active_zones", value: String(h.activeZones) },
        { label: "lanes_flagged", value: String(h.lanesFlagged) },
        { label: "lanes_with_geometry", value: `${h.lanesWithGeometry}/${h.lanesTotal}` },
        { label: "nodes_in_zone", value: String(h.nodesInZone) },
      ],
    },
  };
}
