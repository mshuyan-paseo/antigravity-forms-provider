import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { runAcpProviderWithForms } from "./acp-forms.ts";
import { sanitizeAntigravityLaunch } from "./launch-guard.ts";
import { createUpstreamRegistration } from "./upstream/provider.ts";

export function createAntigravityFormsProvider(): ProviderRegistration {
  const upstream = createUpstreamRegistration(runAcpProviderWithForms);
  const upstreamStatus = upstream.status;
  const upstreamInstallation = upstream.installation;
  const upstreamInspect = upstreamInstallation?.inspect;

  return {
    ...upstream,
    id: "antigravity-forms",
    label: "Antigravity（问答表单）",
    description: "Official Antigravity CLI with native Paseo question forms",
    ...(upstreamStatus
      ? {
          async status(input) {
            return upstreamStatus({
              ...input,
              launch: await sanitizeAntigravityLaunch(input.launch),
            });
          },
        }
      : {}),
    async connect(request) {
      return upstream.connect({
        ...request,
        launch: await sanitizeAntigravityLaunch(request.launch),
      });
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
