/**
 * Safe to say. Built and switched off (SAFE_TO_SAY_ENABLED) until a lawyer has reviewed it; see
 * docs/SAFE_TO_SAY.md. A server component with no client script.
 */
import { cookies } from "next/headers";
import Link from "next/link";
import { loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import {
  ALTERNATIVE_LABEL,
  CATEGORY_LABEL,
  CONSENT_TEXT,
  KEEP_NAME_TEXT,
  LAWFUL_ALTERNATIVES,
  LIMITS,
  PROMISES,
  SAFE_TO_SAY_CATEGORIES,
  guidanceFor,
  isSafeToSayEnabled,
  type SafeToSayCategory,
} from "@/lib/safe-to-say/guidance";

export const dynamic = "force-dynamic";
export const metadata = { title: "Safe to say · SupplyChainPulse" };

export default async function SafeToSayPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!isSafeToSayEnabled()) {
    return (
      <div className="mx-auto w-full max-w-2xl px-4 py-8">
        <h1 className="text-xl font-semibold tracking-tight">Safe to say</h1>
        <p className="mt-3 text-[13px] text-muted-foreground">
          This channel is not switched on yet. It is built and waiting for a legal review first, so that what it promises is true.
        </p>
      </div>
    );
  }

  const query = await searchParams;
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  const done = typeof query.done === "string" ? query.done : null;
  const error = typeof query.error === "string" ? query.error : null;
  const code = typeof query.code === "string" ? query.code : null;
  const category = SAFE_TO_SAY_CATEGORIES.includes(query.category as SafeToSayCategory) ? (query.category as SafeToSayCategory) : null;
  const guidance = done === "submitted" && category !== null ? guidanceFor(category) : null;

  return (
    <div className="mx-auto w-full max-w-2xl px-4 py-6">
      <h1 className="text-xl font-semibold tracking-tight">Safe to say</h1>
      <p className="mt-2 text-[13px]">If something went wrong, or looks wrong, you can say so here and get a lawful way forward.</p>

      <h2 className="mt-5 text-sm font-semibold">What we promise</h2>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-[12px]">
        {PROMISES.map((text) => (
          <li key={text}>{text}</li>
        ))}
      </ul>
      <h2 className="mt-4 text-sm font-semibold">What we cannot promise</h2>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-[12px]">
        {LIMITS.map((text) => (
          <li key={text}>{text}</li>
        ))}
      </ul>

      {error && <p className="mt-4 rounded border border-red-500/50 p-2 text-[12px]">{error}</p>}
      {done === "withdrawn" && <p className="mt-4 rounded border p-2 text-[12px]">Done. Your consent is withdrawn and any name kept with the report is removed.</p>}
      {done === "erased" && <p className="mt-4 rounded border p-2 text-[12px]">Done. The report is deleted.</p>}

      {guidance && (
        <section className="mt-5 rounded border border-emerald-500/40 p-3 text-[12px]">
          <p>{guidance.acknowledgement}</p>
          <p className="mt-2">{guidance.fact}</p>
          <p className="mt-2 font-medium">Ways forward</p>
          <ul className="list-disc space-y-1 pl-5">
            {guidance.alternatives.map((alternative) => (
              <li key={alternative.code}>{alternative.text}</li>
            ))}
          </ul>
          {guidance.professional && <p className="mt-2">{guidance.professional}</p>}
          <p className="mt-2 text-muted-foreground">{guidance.decision}</p>
          {code && (
            <p className="mt-2">
              Your report code, if you ever want to withdraw or delete this: <code>{code}</code>
            </p>
          )}
        </section>
      )}

      {!session.ok ? (
        <p className="mt-5 text-[13px]">
          Please <Link className="underline" href="/login">sign in</Link> to use this.
        </p>
      ) : (
        <>
          <form method="post" action="/api/safe-to-say" className="mt-5 space-y-3 text-[12px]">
            <input type="hidden" name="action" value="submit" />
            <label className="block">
              What is it about?
              <select name="category" required className="mt-1 block w-full rounded border bg-background px-2 py-1.5">
                {SAFE_TO_SAY_CATEGORIES.map((value) => (
                  <option key={value} value={value}>
                    {CATEGORY_LABEL[value]}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              Which way forward are you taking, or have you not found one?
              <select name="lawful_alternative" required className="mt-1 block w-full rounded border bg-background px-2 py-1.5">
                {LAWFUL_ALTERNATIVES.map((value) => (
                  <option key={value} value={value}>
                    {ALTERNATIVE_LABEL[value]}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              Where does it stand?
              <select name="outcome" className="mt-1 block w-full rounded border bg-background px-2 py-1.5">
                <option value="unknown">Not sure yet</option>
                <option value="open">Still open</option>
                <option value="resolved">Resolved</option>
              </select>
            </label>
            <label className="flex items-start gap-2">
              <input type="checkbox" name="keep_name" className="mt-0.5" />
              <span>{KEEP_NAME_TEXT}</span>
            </label>
            <label className="flex items-start gap-2">
              <input type="checkbox" name="training_consent" className="mt-0.5" />
              <span>{CONSENT_TEXT}</span>
            </label>
            <button type="submit" className="rounded border px-3 py-1.5 hover:bg-muted">
              Send
            </button>
          </form>

          <form method="post" action="/api/safe-to-say" className="mt-6 space-y-2 border-t pt-4 text-[12px]">
            <p className="font-medium">Withdraw or delete an earlier report</p>
            <input name="code" placeholder="Report code" className="w-full rounded border bg-background px-2 py-1.5" />
            <div className="flex gap-2">
              <button type="submit" name="action" value="withdraw" className="rounded border px-3 py-1.5 hover:bg-muted">
                Withdraw consent and remove my name
              </button>
              <button type="submit" name="action" value="erase" className="rounded border px-3 py-1.5 hover:bg-muted">
                Delete the report
              </button>
            </div>
          </form>
        </>
      )}
    </div>
  );
}
