/**
 * Creating a requirement, and running it against the supplier base.
 *
 * Two capabilities, deliberately separate: writing down what is needed (`enter_data`) and deciding
 * to go and look for it (`source_requirement`). In most organisations those are the same person;
 * in some they are emphatically not, and the model should not assume.
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { can, loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { getPool } from "@/lib/db/pool";
import { consoleLogger } from "@/lib/logger";
import { publicReason } from "@/lib/http/public-error";
import { createRequirement } from "@/lib/suppliers/requirements";
import { sourceRequirement } from "@/lib/suppliers/sourcing";

export const dynamic = "force-dynamic";

const specValue = z.union([
  z.object({ type: z.literal("number"), value: z.number(), unit: z.string().optional() }),
  z.object({ type: z.literal("range"), min: z.number(), max: z.number(), unit: z.string().optional() }),
  z.object({ type: z.literal("text"), value: z.string() }),
  z.object({ type: z.literal("list"), values: z.array(z.string()).min(1) }),
  z.object({ type: z.literal("boolean"), value: z.boolean() }),
]);

const attribute = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  comparator: z.enum(["equals", "at_least", "at_most", "within", "one_of", "includes_all"]),
  expected: specValue,
  severity: z.enum(["blocking", "advisory"]),
  tolerance: z.number().min(0).max(1).optional(),
});

const bodySchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
  attributes: z.array(attribute).min(1),
  quantityUnits: z.number().int().positive().optional(),
  neededBy: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  regulatoryPolicyId: z.string().uuid().optional(),
  jurisdiction: z.string().optional(),
  /** Assess against the supplier base immediately, if the profile may. */
  sourceNow: z.boolean().optional(),
});

export async function POST(request: Request): Promise<NextResponse> {
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  if (!session.ok) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (!can(session.operator, "enter_data")) {
    return NextResponse.json(
      { error: `Your profile (${session.operator.role.replace(/_/g, " ")}) cannot record requirements.` },
      { status: 403 },
    );
  }

  let parsed;
  try {
    parsed = bodySchema.parse(await request.json());
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof z.ZodError ? error.issues[0].message : "Could not read the submission." },
      { status: 400 },
    );
  }

  try {
    const requirementId = await createRequirement(getPool(), {
      ...parsed,
      createdBy: session.operator.name,
    });

    let sourced = null;
    if (parsed.sourceNow === true && can(session.operator, "source_requirement")) {
      const result = await sourceRequirement(getPool(), requirementId);
      sourced = {
        assessed: result.assessed,
        direct: result.direct,
        adaptable: result.adaptable,
        integrable: result.integrable,
        drafted: result.intimationsDrafted,
        blockedByScreening: result.blockedByScreening,
      };
    }

    consoleLogger.info("Requirement recorded", {
      operator: session.operator.name,
      requirementId,
      sourced: sourced !== null,
    });
    return NextResponse.json({ requirementId, sourced });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    consoleLogger.warn("Requirement could not be saved", { operator: session.operator.name, reason });
    return NextResponse.json({ error: publicReason(error) }, { status: 400 });
  }
}
