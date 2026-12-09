import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { runAcpProviderWithForms } from "./acp-forms.ts";
import { sanitizeAntigravityLaunch } from "./launch-guard.ts";
import { createStatusCache } from "./status-cache.ts";
import { createUpstreamRegistration } from "./upstream/provider.ts";
import type { ExecCommandLike } from "./ephemeral-cleanup.ts";

export interface AntigravityFormsProviderOptions {
  /** Injectable clock and TTLs for deterministic tests; defaults keep the no-argument call unchanged. */
  now?: () => number;
  freshTtlMs?: number;
  staleTtlMs?: number;
  negativeTtlMs?: number;
  /** Injectable cleanup runner for ephemeral native sessions; defaults to `@getpaseo/plugin/server` `execCommand`. */
  runClean?: ExecCommandLike;
}

export function createAntigravityFormsProvider(
  options: AntigravityFormsProviderOptions = {},
): ProviderRegistration {
  const upstream = createUpstreamRegistration((providerOptions) => runAcpProviderWithForms(providerOptions, options.runClean));
  const upstreamStatus = upstream.status;
  const upstreamInstallation = upstream.installation;
  const upstreamInspect = upstreamInstallation?.inspect;

  const statusCache = upstreamStatus
    ? createStatusCache({
        probe: (launch) => upstreamStatus({ launch }),
        now: options.now,
        freshTtlMs: options.freshTtlMs,
        staleTtlMs: options.staleTtlMs,
        negativeTtlMs: options.negativeTtlMs,
      })
    : undefined;

  return {
    ...upstream,
    id: "antigravity-forms",
    label: "Antigravity（问答表单）",
    description: "Official Antigravity CLI with native Paseo question forms",
    ...(upstreamStatus && statusCache
      ? {
          async status(input) {
            return statusCache.status(await sanitizeAntigravityLaunch(input.launch));
          },
        }
      : {}),
    async connect(request) {
      const launch = await sanitizeAntigravityLaunch(request.launch);
      try {
        const connection = await upstream.connect({ ...request, launch });
        // A live connection proves availability; seed the cache so the first daemon status is fast.
        if (launch) statusCache?.prewarm(launch);
        return connection;
      } catch (error) {
        // A failed connect contradicts any cached "available"; drop it so status re-probes.
        statusCache?.invalidate(launch);
        throw error;
      }
    },
    ...(upstreamInstallation
      ? {
          installation: {
            ...upstreamInstallation,
            ...(upstreamInspect
              ? {
                  async inspect(input) {
                    return upstreamInspect({
                      ...input,
                      launch: await sanitizeAntigravityLaunch(input.launch),
                    });
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}
