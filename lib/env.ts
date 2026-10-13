import { z } from "zod";

const connectionEnvSchema = z.object({
  DATABASE_URL: z
    .string({ error: "DATABASE_URL is required (postgres://user:pass@host:5432/db)" })
    .regex(/^postgres(ql)?:\/\//, "DATABASE_URL must be a postgres:// or postgresql:// URL"),
  REDIS_URL: z
    .string()
    .regex(/^rediss?:\/\//, "REDIS_URL must be a redis:// or rediss:// URL")
    .default("redis://localhost:6379"),
  /** Max signals the worker processes in parallel. Each holds at most one DB connection at a time. */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  /** pg pool size. Keep >= WORKER_CONCURRENCY. */
  DB_POOL_MAX: z.coerce.number().int().min(1).max(200).default(10),
});

export type ConnectionEnv = z.infer<typeof connectionEnvSchema>;

function formatIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n");
}

/** Parse and validate connection settings. Throws one readable error listing every problem. */
export function loadConnectionEnv(source: Readonly<Record<string, string | undefined>> = process.env): ConnectionEnv {
  const parsed = connectionEnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid environment configuration:\n${formatIssues(parsed.error)}`);
  }
  return parsed.data;
}

export { formatIssues };
