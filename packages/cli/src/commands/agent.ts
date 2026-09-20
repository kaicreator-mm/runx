/**
 * `ecf agent [-- agent flags]`
 *
 * Delegates to @ecf/node-agent's main() (§11): env-driven configuration
 * (ECF_CONTROL_PLANE_URL, ECF_AGENT_TOKEN, ECF_RUNTIME_BACKEND, …) with
 * `--field value` argv overrides handled by loadAgentConfig.
 */
import { main as agentMain } from "@ecf/node-agent";
import { installAgentFetchWorkarounds } from "../workarounds.ts";
import type { CommandContext } from "../context.ts";

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  // See workarounds.ts W1: node-agent's log body shape vs control-plane's
  // bare-array endpoint. main() builds its own client on the global fetch,
  // so the fix must be installed process-wide before delegating.
  installAgentFetchWorkarounds();
  ctx.stdout("[ecf] starting node agent (delegate to @ecf/node-agent)…");
  await agentMain(ctx.env, args);
  // The loop keeps the process alive via heartbeat timers; SIGINT/SIGTERM
  // handlers are installed by node-agent main().
  return 0;
}
