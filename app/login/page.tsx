/**
 * Operator sign-in.
 *
 * There is no username field: an operator token identifies who holds it, and asking for a name
 * beside it would invite someone to claim a name they do not have. The name comes from the
 * configuration the token matches, which is what makes an approval attributable.
 */
import { isAuthConfigured, loadAuthConfig } from "@/lib/auth/session";

export const dynamic = "force-dynamic";
export const metadata = { title: "Sign in · SupplyChainPulse" };

const MESSAGE: Record<string, string> = {
  rejected: "That token was not accepted.",
  "slow-down": "Too many failed attempts from this address. Wait a few minutes and try again.",
  unconfigured:
    "Operator access is not configured on this deployment, so there is nothing to sign in to. Set OPERATOR_TOKENS and OPERATOR_SESSION_SECRET.",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const error = (await searchParams).error;
  const configured = isAuthConfigured(loadAuthConfig());
  const message = typeof error === "string" ? MESSAGE[error] : undefined;

  return (
    <div className="mx-auto w-full max-w-sm px-4 py-12">
      <p className="text-[11px] uppercase tracking-wider text-muted-foreground">SupplyChainPulse</p>
      <h1 className="mt-1 text-xl font-semibold tracking-tight">Operator sign-in</h1>
      <p className="mt-2 text-[13px] text-muted-foreground">
        Approving a calibration or clearing a sanctions review is recorded against the person who did it.
        Signing in is how the system knows whose name to write.
      </p>

      {message !== undefined && (
        <p className="mt-4 rounded border border-red-500/40 bg-red-500/5 p-3 text-[13px]">{message}</p>
      )}

      {configured && (
        <form method="post" action="/api/auth" className="mt-5 space-y-3">
          <label className="block text-[13px] font-medium" htmlFor="token">
            Operator token
          </label>
          <input
            id="token"
            name="token"
            type="password"
            autoComplete="current-password"
            required
            className="w-full rounded border bg-background px-3 py-2 text-sm"
          />
          <button type="submit" className="w-full rounded bg-foreground px-3 py-2 text-sm text-background">
            Sign in
          </button>
        </form>
      )}

      <p className="mt-6 text-[11px] text-muted-foreground">
        The read-only view needs no sign-in:{" "}
        <a className="underline" href="/operations">
          /operations
        </a>
        .
      </p>
    </div>
  );
}
