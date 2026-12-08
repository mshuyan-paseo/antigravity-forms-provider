import type { ProviderLaunch, ProviderStatus } from "@getpaseo/plugin/server/provider";

/**
 * `upstream.status()` spawns a fresh `agy acp` handshake on every call, which is slow enough on
 * translated hosts (ARM64 Linux under QEMU) to blow the daemon's 1500ms status deadline. This cache
 * keeps `status()` millisecond-fast while still re-probing often enough to notice install/sign-in
 * changes. It lives beside `server/provider.ts` so `server/upstream/provider.ts` stays untouched and
 * easy to sync from upstream.
 */

/** Positive results stay authoritative for this long before a background refresh is considered. */
export const DEFAULT_FRESH_TTL_MS = 60_000;
/** Positive results may still be served (while revalidating) up to this age. */
export const DEFAULT_STALE_TTL_MS = 600_000;
/** Negative results expire quickly so a fixed install/sign-in recovers without a long wait. */
export const DEFAULT_NEGATIVE_TTL_MS = 5_000;

// agy 1.5.14 reads its sign-in from a token file when any of these is set, and from the OS keyring
// otherwise. Mirrors upstream/provider.ts; keep the two in sync when updating upstream.
const sshSessionVariables = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"];

export interface StatusCacheOptions {
  /** Probe the provider. An undefined launch passes straight through to the upstream default. */
  probe: (launch: ProviderLaunch | undefined) => Promise<ProviderStatus>;
  /** Injectable clock so tests can advance time deterministically. Defaults to Date.now. */
  now?: () => number;
  freshTtlMs?: number;
  staleTtlMs?: number;
  negativeTtlMs?: number;
}

export interface StatusCache {
  status(launch: ProviderLaunch | undefined): Promise<ProviderStatus>;
  /** Seed a fresh positive result right after a successful connect, so even the first status is fast. */
  prewarm(launch: ProviderLaunch): void;
  /** Drop the cached positive right after a failed connect, so status stops serving a stale "available". */
  invalidate(launch: ProviderLaunch | undefined): void;
}

interface CacheEntry {
  status: ProviderStatus;
  probedAt: number;
}

/** Mirrors describeSignIn in upstream/provider.ts so a prewarm reads exactly like a real probe. */
function describeSignIn(env: Readonly<Record<string, string>>): string {
  const variable = sshSessionVariables.find((name) => env[name]);
  return variable
    ? `SSH session: yes (${variable})\nSign-in: can differ from agy outside SSH`
    : "SSH session: no\nSign-in: can differ from agy over SSH";
}

/**
 * Deterministic key over the parts that can change the result: the command, its arguments, and the
 * SSH variables that decide which sign-in agy uses. Other env vars are deliberately excluded.
 */
function cacheKey(launch: ProviderLaunch): string {
  const ssh = sshSessionVariables.map((name) => launch.env[name] ?? null);
  return JSON.stringify([launch.command, launch.args, ssh]);
}

export function createStatusCache(options: StatusCacheOptions): StatusCache {
  const { probe } = options;
  const now = options.now ?? Date.now;
  const freshTtlMs = options.freshTtlMs ?? DEFAULT_FRESH_TTL_MS;
  const staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
  const negativeTtlMs = options.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;

  const entries = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<ProviderStatus>>();
  // Per-key generation, bumped by prewarm/invalidate. A probe that was already running captures the
  // generation it started under and must not overwrite connect-derived state from a newer generation.
  const versions = new Map<string, number>();

  /** One probe per key at a time: concurrent callers share the same in-flight promise. */
  function probeOnce(key: string, launch: ProviderLaunch): Promise<ProviderStatus> {
    const existing = inflight.get(key);
    if (existing) return existing;
    const startedVersion = versions.get(key) ?? 0;
    let pending!: Promise<ProviderStatus>;
    pending = (async () => {
      try {
        const status = await probe(launch);
        if ((versions.get(key) ?? 0) === startedVersion) {
          entries.set(key, { status, probedAt: now() });
        }
        return status;
      } catch (error) {
        // A probe that throws leaves no trustworthy result; drop any entry so the next status()
        // re-probes instead of serving a stale one — but only within the generation we started under.
        if ((versions.get(key) ?? 0) === startedVersion) {
          entries.delete(key);
        }
        throw error;
      } finally {
        // Only clear our own slot: prewarm/invalidate may have replaced it with a newer probe.
        if (inflight.get(key) === pending) inflight.delete(key);
      }
    })();
    inflight.set(key, pending);
    return pending;
  }

  /** Stale-while-revalidate: refresh in the background, deduped, and never left as an unhandled rejection. */
  function refreshInBackground(key: string, launch: ProviderLaunch): void {
    void probeOnce(key, launch).catch(() => {});
  }

  return {
    async status(launch) {
      // No launch means "not configured"; pass through and never read or write the positive cache.
      if (!launch) return probe(undefined);
      const key = cacheKey(launch);
      const entry = entries.get(key);
      if (entry) {
        const age = now() - entry.probedAt;
        if (entry.status.available) {
          if (age < freshTtlMs) return entry.status;
          if (age < staleTtlMs) {
            refreshInBackground(key, launch);
            return entry.status;
          }
          // Older than the reusable window: re-probe synchronously below.
        } else if (age < negativeTtlMs) {
          return entry.status;
        }
      }
      return probeOnce(key, launch);
    },
    prewarm(launch) {
      const key = cacheKey(launch);
      versions.set(key, (versions.get(key) ?? 0) + 1);
      inflight.delete(key);
      entries.set(key, {
        status: { available: true, diagnostic: describeSignIn(launch.env) },
        probedAt: now(),
      });
    },
    invalidate(launch) {
      if (!launch) return;
      const key = cacheKey(launch);
      versions.set(key, (versions.get(key) ?? 0) + 1);
      inflight.delete(key);
      entries.delete(key);
    },
  };
}
