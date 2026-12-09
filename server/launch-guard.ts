import { access } from "node:fs/promises";

export interface LaunchLike {
  command: string;
  args: readonly string[];
  env: Record<string, string>;
}

const BRIDGE_PATH_PATTERN = /[\\/]agy-bridge\.mjs$/i;
export const AGY_EXECUTABLE_PATTERN = /(?:^|[\\/])agy(?:\.exe)?$/i;

/**
 * Resolves the actual Antigravity executable from a launch descriptor.
 *
 * When the launch uses the `agy-bridge.mjs` wrapper, the real executable is the third
 * positional argument (`args[2]`). This is independent of whether the bridge file still
 * exists on disk, so cleanup can target the true `agy` binary even when the bridge is
 * present.
 */
export function resolveAgyExecutable(launch: LaunchLike): string {
  if (launch.args.length < 3) return launch.command;
  const [bridgePath, , targetCommand] = launch.args;
  if (typeof bridgePath !== "string" || typeof targetCommand !== "string") return launch.command;
  if (!BRIDGE_PATH_PATTERN.test(bridgePath) || !AGY_EXECUTABLE_PATTERN.test(targetCommand)) {
    return launch.command;
  }
  return targetCommand;
}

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
