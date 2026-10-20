/**
 * The operator's view of the pipeline, at three levels of detail.
 *
 * Phases 6 to 9 added gates that can each stop outreach independently — suppression, consent,
 * denied-party screening, the verification hold — plus the calibration ledger and hazard zones.
 * Until now every one of them was reachable only from a CLI, so "why has nothing been sent" took
 * four terminal commands to answer. This page answers it in one read, worded for whoever is asking:
 *
 *   /operations?view=plain      no jargon, for a reader who needs the state and the next step
 *   /operations?view=business   the same items in finance and industry terms, with the numbers
 *   /operations?view=technical  identifiers, thresholds, table names and the exact command
 *
 * Read-only until an operator signs in. Approving a calibration or clearing a sanctions review are
 * accountable acts that must record who made them, so the controls appear only with a session to
 * attribute them to, and only in the technical view. With `OPERATOR_TOKENS` unset there is no
 * sign-in at all and the page stays a read-only surface — unconfigured means closed, never open.
 *
 * A server component. It degrades rather than blanking: if the database is unreachable the page
 * says so plainly instead of throwing.
 */
import { cookies } from "next/headers";
import { ReadoutView } from "@/components/operations/readout-view";
import { can, isAuthConfigured, loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { getPool } from "@/lib/db/pool";
import { buildReadouts, isReadoutMode, type ReadoutMode } from "@/lib/operations/readout";
import { loadOperationsSnapshot } from "@/lib/operations/snapshot";
import { loadPipelineConfig } from "@/lib/pipeline/config";

export const dynamic = "force-dynamic";
export const metadata = { title: "Operations · SupplyChainPulse" };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default async function OperationsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const requested = params.view;
  const mode: ReadoutMode = isReadoutMode(requested) ? requested : "plain";

  const authConfig = loadAuthConfig();
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, authConfig);
  const operator = session.ok ? session.operator.name : null;
  // Which controls to draw. The route checks authority again on submit; this only keeps the screen
  // honest about what this profile can do.
  const permissions = session.ok
    ? {
        role: session.operator.role,
        runScreening: can(session.operator, "run_screening"),
        clearReview: can(session.operator, "clear_review"),
        approveCalibration: can(session.operator, "approve_calibration"),
      }
    : null;
  const flash = {
    done: typeof params.done === "string" ? params.done : null,
    error: typeof params.error === "string" ? params.error : null,
  };

  // Only the read is guarded: constructing JSX inside a try would not catch render errors anyway,
  // and an error boundary is the right tool for those.
  let loaded: { readout: ReturnType<typeof buildReadouts>[ReadoutMode]; takenAt: Date } | null = null;
  let failure: string | null = null;
  try {
    const config = loadPipelineConfig();
    const snapshot = await loadOperationsSnapshot(getPool(), config);
    loaded = { readout: buildReadouts(snapshot)[mode], takenAt: snapshot.takenAt };
  } catch (error) {
    failure = describe(error);
  }

  if (loaded !== null) {
    return (
      <ReadoutView
        readout={loaded.readout}
        takenAt={loaded.takenAt}
        operator={operator}
        permissions={permissions}
        signInAvailable={isAuthConfigured(authConfig)}
        flash={flash}
      />
    );
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Operations</p>
      <h1 className="mt-1 text-xl font-semibold tracking-tight">Cannot read the current state</h1>
      <p className="mt-2 text-[13px] text-muted-foreground">
        The database did not answer, so this page cannot say whether outreach is running. That is not the
        same as everything being fine — treat the pipeline as unknown until this reads cleanly.
      </p>
      <pre className="mt-3 overflow-x-auto rounded border bg-muted/50 p-2 font-mono text-[11px]">
        {failure}
      </pre>
    </div>
  );
}
