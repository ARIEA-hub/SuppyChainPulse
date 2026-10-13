import type { DisclosureMode, OutreachCopyPayload } from "@/lib/pipeline/masking";
// Type-only, so this erases at compile time and introduces no import cycle.
import type { Verdict } from "@/lib/pipeline/verification";

export type { DisclosureMode, OutreachCopyPayload };

/** Tier assigned from the cosine-similarity bands in spec §3.1. Matches the `match_tier` CHECK constraint. */
export type MatchTier = "high_priority" | "secondary_niche";

/** Matches the `match_status` CHECK constraint on matched_opportunities. */
export type MatchStatus =
  | "detected"
  | "outreach_queued"
  | "outreach_sent"
  | "replied"
  | "bid_submitted"
  | "declined"
  /** The recipient's address is on the suppression list (migration 0006). Terminal. */
  | "suppressed";

export interface SignalProcessingPayload {
  signalId: string;
}

export interface SignalRecord {
  id: string;
  title: string;
  description: string | null;
  pillar: string;
  allocatedBudget: number;
  currency: string;
  projectVisibilityState: boolean;
  requiredTrades: string[];
  hasEmbedding: boolean;
  /** Provenance of the stored vector; `null` when it has none (legacy, seeded or directly written). */
  embeddingModel: string | null;
  embeddingCanonicalWeight: number | null;
}


/** One contractor that passed the trade, radius and similarity filters for a signal. */
export interface ContractorCandidate {
  contractorId: string;
  companyName: string;
  primaryTrade: string;
  /** Where outreach would be sent; its unsubscribe token is issued for this address. */
  contactEmail: string;
  /** The signal-required trade this contractor actually qualifies for (primary preferred over secondary). */
  matchedTrade: string;
  distanceMiles: number;
  cosineSimilarity: number;
  tier: MatchTier;
  /** How much of the signal this match is permitted to reveal. */
  disclosureMode: DisclosureMode;
  /** Status of an existing matched_opportunities row for this (signal, contractor), if any. */
  existingStatus: MatchStatus | null;
  /** Residential or consumer phrase found in the contractor's stated capability (migration 0012). */
  riskMarker: string | null;
  /** Newest verification verdict for this pairing, if any. */
  verificationVerdict: Verdict | null;
  /**
   * True when a high-priority score is held back rather than dispatched, because the capability
   * carries a setting marker and no `qualified` verdict has released it.
   */
  heldForVerification: boolean;
}

/** A regulatory notice candidate: a contractor whose trade is affected by a policy. */
export interface PolicyNoticeCandidate {
  contractorId: string;
  companyName: string;
  contactEmail: string;
  matchedTrade: string;
  distanceMiles: number;
  cosineSimilarity: number;
  policyId: string;
  policyCode: string;
  policyTitle: string;
  jurisdiction: string;
  impactSummary: string | null;
  enforcementDate: string;
  existingStatus: MatchStatus | null;
}

/** Produces the cold-outreach email for one contractor. Implementations must throw on failure — never return "". */
export interface OutreachCopyGenerator {
  generate(payload: OutreachCopyPayload): Promise<string>;
}

interface PipelineCounts {
  /** Rows written or refreshed this run (excludes rows already past 'detected'). */
  matched: number;
  /** High-priority matches with generated copy, now 'outreach_queued'. */
  queued: number;
  /** Secondary-niche matches parked as 'detected' awaiting LLM verification. */
  pendingVerification: number;
  /** High-priority matches whose copy generation failed; stored as 'detected' and retried on the next run. */
  copyFailures: number;
  /** Candidates skipped because their row had already progressed past 'detected'. */
  alreadyProcessed: number;
  /**
   * Matches that would have been queued but were kept as 'detected' because no outreach sender identity
   * is configured (see PipelineConfig.outreachSender). Queued on the first run after it is set.
   */
  heldNoSender: number;
  /**
   * Contractors that qualified but were not matched because their country requires consent before the
   * first commercial message and none is on file (migration 0007). Not an error: it is the law working.
   */
  consentBlocked: number;
  /**
   * Contractors skipped for want of a current clear denied-party screening result (migration 0008):
   * never screened, screened before the current list snapshots, or blocked/under review.
   */
  screeningBlocked: number;
  /**
   * Matches that scored at or above the high threshold but were held rather than dispatched, because
   * the contractor states residential or consumer work (migration 0012). They wait for a verification
   * verdict. Calibration on 13 Oct 2026 put three such false positives at 0.93-0.94.
   */
  heldForVerification: number;
}

export type PipelineResult =
  | ({
      status: "success";
      signalId: string;
      /** `full` for a public signal; `asymmetric` when masking and policy routing were applied. */
      disclosure: "full" | "asymmetric";
      /** Targeted matches written with `disclosure_mode = 'masked'`. */
      maskedMatches: number;
      /** Regulatory notices written with `disclosure_mode = 'policy_only'`. */
      policyNotices: number;
      /**
       * Contractors that qualified on trade and radius but were not scored because their vector is
       * missing or from another embedding space. They are matched once `npm run embeddings:reembed`
       * brings them into the active space.
       */
      staleContractorsSkipped: number;
      /** Policies relevant to the signal but skipped for the same reason. */
      stalePoliciesSkipped: number;
    } & PipelineCounts)
  | {
      /** Only reachable when CONFIDENTIAL_DISCLOSURE_MODE=halt restores the Phase 1 behaviour. */
      status: "halted_by_privacy_gate";
      signalId: string;
      matched: 0;
    };

export class SignalNotFoundError extends Error {
  constructor(signalId: string) {
    super(`Signal record not found: ${signalId}`);
    this.name = "SignalNotFoundError";
  }
}

/** The signal exists but cannot be matched yet (e.g. ingestion has not written its embedding). Retryable. */
export class SignalNotReadyError extends Error {
  constructor(signalId: string, reason: string) {
    super(`Signal ${signalId} is not ready for matching: ${reason}`);
    this.name = "SignalNotReadyError";
  }
}
