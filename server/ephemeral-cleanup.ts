import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { resolveAgyExecutable } from "./launch-guard.ts";

/**
 * Shape of the command runner used to invoke `agy conversations clean --yes <id>`.
 * Kept injectable so unit tests can fully cover queueing, deduplication,
 * retries, invalid-id rejection and disposal without spawning real processes.
 */
export type ExecCommandLike = (
  command: string,
  args: string[],
  options?: { env?: Readonly<Record<string, string>> },
) => Promise<{ stdout: string; stderr: string }>;

export interface CreateEphemeralCleanupOptions {
  /** Antigravity launch descriptor used to locate the executable and its env. */
  launch: ProviderLaunch;
  /** Command runner; defaults to `@getpaseo/plugin/server` `execCommand`. */
  runClean?: ExecCommandLike;
  /** Maximum extra retry attempts after the first failure. */
  retries?: number;
  /** Initial backoff in milliseconds before the first retry. */
  baseDelayMs?: number;
  /** Logger for non-fatal warnings. */
  logger?: { warn(message: string): void };
}

export interface EphemeralCleanup {
  /** Schedule one native session id for cleanup. Resolves when done or exhausted. */
  schedule(sessionId: string): Promise<void>;
  /** True if the id has ever been scheduled (queued, running, or already cleaned). */
  has(sessionId: string): boolean;
  /** Stop accepting new work and wait for the current task to finish. */
  dispose(): Promise<void>;
}

interface Task {
  sessionId: string;
  resolve: () => void;
}

/** Reject anything that could be interpreted as a shell token or path traversal. */
const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;

export function isValidSessionId(sessionId: unknown): sessionId is string {
  if (typeof sessionId !== "string") return false;
  if (sessionId.length === 0 || sessionId.length > 256) return false;
  return SAFE_ID_RE.test(sessionId);
}

function defaultRunClean(
  command: string,
  args: string[],
  options?: { env?: Readonly<Record<string, string>> },
): ReturnType<ExecCommandLike> {
  return execCommand(command, args, { env: options?.env });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Manages cleanup of short-lived Antigravity native sessions created by catalog discovery
 * or non-persistent Paseo sessions (`persist: false`). Cleanup runs serially, deduplicates
 * identical ids, and retries a bounded number of times before warning and moving on.
 */
export function createEphemeralCleanup(options: CreateEphemeralCleanupOptions): EphemeralCleanup {
  const {
    launch,
    runClean = defaultRunClean,
    retries = 2,
    baseDelayMs = 200,
    logger = console,
  } = options;

  const CLEANED_LIMIT = 1000;
  const queue: Task[] = [];
  const scheduled = new Set<string>();
  const cleaned = new Set<string>();
  const cleanedOrder: string[] = [];
  let running = false;
  let closed = false;

  async function runWithRetry(sessionId: string): Promise<void> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`Invalid ephemeral session id: ${String(sessionId)}`);
    }

    const command = resolveAgyExecutable(launch);
    const args = ["conversations", "clean", "--yes", sessionId];
    const env = { ...launch.env };
    let lastError: unknown;

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        const backoff = baseDelayMs * 2 ** (attempt - 1);
        await delay(backoff);
      }
      try {
        await runClean(command, args, { env });
        return;
      } catch (error) {
        lastError = error;
      }
    }

    logger.warn(`Failed to clean ephemeral Antigravity session ${sessionId}: ${String(lastError)}`);
  }

  async function processQueue(): Promise<void> {
    if (running) return;
    running = true;
    while (queue.length > 0) {
      const task = queue.shift()!;
      try {
        await runWithRetry(task.sessionId);
      } catch (error) {
        logger.warn(String(error));
      } finally {
        scheduled.delete(task.sessionId);
        if (!cleaned.has(task.sessionId)) {
          cleaned.add(task.sessionId);
          cleanedOrder.push(task.sessionId);
          while (cleanedOrder.length > CLEANED_LIMIT) {
            const oldest = cleanedOrder.shift()!;
            cleaned.delete(oldest);
          }
        }
        task.resolve();
      }
    }
    running = false;
  }

  return {
    schedule(sessionId: string): Promise<void> {
      if (closed) return Promise.resolve();
      if (!isValidSessionId(sessionId)) {
        return Promise.reject(new Error(`Invalid ephemeral session id: ${String(sessionId)}`));
      }
      if (scheduled.has(sessionId) || cleaned.has(sessionId)) {
        return Promise.resolve();
      }
      scheduled.add(sessionId);
      return new Promise<void>((resolve) => {
        queue.push({ sessionId, resolve });
        void processQueue();
      });
    },
    has(sessionId: string): boolean {
      return scheduled.has(sessionId) || cleaned.has(sessionId);
    },
    async dispose() {
      closed = true;
      // Drain any work already queued; new schedule() calls are short-circuited above.
      void processQueue();
      while (running || queue.length > 0) {
        await delay(10);
      }
    },
  };
}
