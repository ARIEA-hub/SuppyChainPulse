import { Pool, type PoolConfig } from "pg";
import { loadConnectionEnv } from "@/lib/env";
import { consoleLogger, type Logger } from "@/lib/logger";

/** Build a pg Pool that cannot crash the process on an idle-client error. */
export function createPool(config: PoolConfig, logger: Logger = consoleLogger): Pool {
  const pool = new Pool(config);
  // Without a listener, a dropped idle connection emits an unhandled 'error' event and kills Node.
  pool.on("error", (error) => logger.error("Unexpected error on idle Postgres client", { error }));
  return pool;
}

// Cached on globalThis so Next.js dev hot-reload does not leak a new pool on every module re-evaluation.
const globalForPool = globalThis as unknown as { __scpPool?: Pool };

/** Process-wide pool configured from DATABASE_URL / DB_POOL_MAX. */
export function getPool(): Pool {
  if (!globalForPool.__scpPool) {
    const env = loadConnectionEnv();
    globalForPool.__scpPool = createPool({ connectionString: env.DATABASE_URL, max: env.DB_POOL_MAX });
  }
  return globalForPool.__scpPool;
}

export async function closePool(): Promise<void> {
  const pool = globalForPool.__scpPool;
  globalForPool.__scpPool = undefined;
  if (pool) await pool.end();
}
