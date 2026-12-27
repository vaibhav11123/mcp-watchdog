export type ProbeMode = 'interval' | 'persistent';

export interface MonitorOptions {
  probeMode: ProbeMode;
  pingIntervalMs: number;
  pingTimeoutMs: number;
  maxRetries: number;
  initialBackoffMs: number;
  backoffMultiplier: number;
  maxBackoffMs: number;
  /** After a successful ping, call listTools and expose toolCount (advisory only). */
  checkEmptyTools?: boolean;
  /**
   * After listTools, fingerprint tool names and set toolDrift when the set changes.
   * Also triggers listTools when checkEmptyTools is false.
   */
  detectToolDrift?: boolean;
  /**
   * Interval + HTTP only: HEAD/GET the URL before a full MCP connect.
   * If the endpoint is reachable but MCP ping fails → degraded with an advisory lastError.
   */
  passiveHttpProbe?: boolean;
  /** Injected for tests — defaults to global fetch. */
  passiveHttpFetch?: import('./passiveHttp').FetchLike;
  /** Injected for tests — defaults to Math.random. Use () => 0.5 for no jitter. */
  jitterRand?: () => number;
  /**
   * Optional. After a successful ping, call this MCP tool once to verify credentials.
   * May have side effects or cost. Off unless set.
   */
  authProbe?: AuthProbeConfig;
  /**
   * One-shot callers only (CLI inspect): keep what the server declared in this probe as
   * `ServerStatus.catalog` — every tools/list page, resources and prompts counts, and
   * initialize identity. `schemas` also keeps full tool schemas for schema-level diffs.
   * Off by default, so periodic probes keep no catalog in memory.
   */
  captureCatalog?: 'summary' | 'schemas';
}

/** ±10% jitter on scheduled delays to avoid thundering herd. */
export function jittered(ms: number, rand = Math.random): number {
  const factor = 0.9 + rand() * 0.2;
  return Math.round(ms * factor);
}

export type Debounced<F extends (...args: never[]) => void> = F & {
  /** Runs a pending call now instead of after the wait; no-op when nothing is pending. */
  flush(): void;
};

export function debounce<F extends (...args: never[]) => void>(
  fn: F,
  waitMs: number,
): Debounced<F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingArgs: never[] = [];
  const run = () => {
    timer = undefined;
    fn(...pendingArgs);
  };
  const debounced = ((...args: never[]) => {
    if (timer) clearTimeout(timer);
    pendingArgs = args;
    timer = setTimeout(run, waitMs);
  }) as Debounced<F>;
  debounced.flush = () => {
    if (!timer) return;
    clearTimeout(timer);
    run();
  };
  return debounced;
}

export interface AuthProbeConfig {
  tool: string;
  arguments?: Record<string, unknown>;
}

export interface PerServerOverride {
  probeMode?: ProbeMode;
  pingIntervalMs?: number;
  enabled?: boolean;
  /**
   * Optional. After a successful ping, call this MCP tool once to verify credentials.
   * May have side effects or cost. Off unless set.
   */
  authProbe?: AuthProbeConfig;
}

export interface ResolvedServerOptions {
  enabled: boolean;
  options: MonitorOptions;
}

export function resolveServerOptions(
  globals: MonitorOptions,
  perServer: Record<string, PerServerOverride> | undefined,
  name: string,
): ResolvedServerOptions {
  const override = perServer?.[name];
  if (override?.enabled === false) {
    return { enabled: false, options: globals };
  }
  return {
    enabled: true,
    options: {
      ...globals,
      probeMode: override?.probeMode ?? globals.probeMode,
      pingIntervalMs: override?.pingIntervalMs ?? globals.pingIntervalMs,
      authProbe: override?.authProbe ?? globals.authProbe,
    },
  };
}
