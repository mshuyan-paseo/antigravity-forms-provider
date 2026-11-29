import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAntigravityFormsProvider } from "./server/provider.ts";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createAntigravityFormsProvider());
  return () => {};
}
