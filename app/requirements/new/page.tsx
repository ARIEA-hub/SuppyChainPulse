/**
 * Recording a requirement.
 *
 * Writing down what is needed and deciding to go looking for it are separate capabilities, so the
 * "assess now" option appears only for a profile that holds both.
 */
import { cookies } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { RequirementForm } from "@/components/requirements/requirement-form";
import { can, loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { getPool } from "@/lib/db/pool";
import { listPolicies } from "@/lib/suppliers/requirements";

export const dynamic = "force-dynamic";
export const metadata = { title: "Add requirement · SupplyChainPulse" };

export default async function NewRequirementPage() {
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  if (!session.ok) redirect("/login");

  if (!can(session.operator, "enter_data")) {
    return (
      <div className="mx-auto w-full max-w-3xl px-4 py-6">
        <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Requirements</p>
        <h1 className="mt-1 text-xl font-semibold tracking-tight">Not your profile&apos;s job</h1>
        <p className="mt-2 text-[13px] text-muted-foreground">
          You are signed in as <strong>{session.operator.name}</strong> (
          {session.operator.role.replace(/_/g, " ")}), which can read the register but not add to it.
        </p>
        <p className="mt-3 text-[13px]">
          <Link className="underline" href="/requirements">
            Back to the register
          </Link>
        </p>
      </div>
    );
  }

  let policies: Awaited<ReturnType<typeof listPolicies>> = [];
  try {
    policies = await listPolicies(getPool());
  } catch {
    // A missing policy list is not a reason to block recording a requirement.
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Requirements</p>
      <h1 className="mt-1 text-xl font-semibold tracking-tight">Add a requirement</h1>
      <p className="mt-2 text-[13px] text-muted-foreground">
        Describe what is needed precisely enough to match against. Suppliers are then assessed on what
        their machines and materials can actually do, not on whether their catalogue happens to list it.
      </p>

      <div className="mt-5">
        <RequirementForm
          signedInAs={session.operator.name}
          canSource={can(session.operator, "source_requirement")}
          policies={policies}
        />
      </div>
    </div>
  );
}
