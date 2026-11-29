import { access } from "node:fs/promises";

export interface LaunchLike {
  command: string;
  args: readonly string[];
  env: Record<string, string>;
}

const BRIDGE_PATH_PATTERN = /[\\/]agy-bridge\.mjs$/i;
const AGY_EXECUTABLE_PATTERN = /(?:^|[\\/])agy(?:\.exe)?$/i;

/**
 * Unwraps an `agy-bridge.mjs` launch command back to the underlying `agy` executable when the
 * bridge script has been removed (for instance if `antigravity-accounts` was uninstalled while
 * `config.providers["antigravity-forms"].command` still referenced the bridge).
 */
export async function sanitizeAntigravityLaunch<T extends LaunchLike | undefined>(launch: T): Promise<T> {
  if (!launch || launch.args.length < 4) return launch;
  const [bridgePath, , targetCommand, ...targetArgs] = launch.args;
  if (!bridgePath || !targetCommand) return launch;
  if (!BRIDGE_PATH_PATTERN.test(bridgePath) || !AGY_EXECUTABLE_PATTERN.test(targetCommand)) {
    return launch;
  }
  try {
    await access(bridgePath);
    return launch;
  } catch {
    return {
      ...launch,
      command: targetCommand,
      args: targetArgs,
    } as T;
  }
}
