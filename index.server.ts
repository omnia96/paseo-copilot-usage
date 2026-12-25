import type { PluginServerContext } from "@getpaseo/plugin/server";
import { copilotUsageRegistration } from "./server/copilot-usage";

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource(copilotUsageRegistration());
  return () => {};
}
