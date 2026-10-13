export type LogMeta = Record<string, unknown>;

export interface Logger {
  info(message: string, meta?: LogMeta): void;
  warn(message: string, meta?: LogMeta): void;
  error(message: string, meta?: LogMeta): void;
}

function serializeError(value: unknown): unknown {
  return value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value;
}

function emit(
  sink: (...args: unknown[]) => void,
  level: string,
  message: string,
  meta?: LogMeta,
): void {
  if (!meta) {
    sink(`[${level}] ${message}`);
    return;
  }
  const safe = Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, serializeError(v)]));
  sink(`[${level}] ${message}`, JSON.stringify(safe));
}

/** Console-backed logger. The message stays a stable, greppable string; variable data goes in `meta`. */
export const consoleLogger: Logger = {
  info: (message, meta) => emit(console.log, "info", message, meta),
  warn: (message, meta) => emit(console.warn, "warn", message, meta),
  error: (message, meta) => emit(console.error, "error", message, meta),
};

/** Logger that discards everything — for tests that do not assert on log output. */
export const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
