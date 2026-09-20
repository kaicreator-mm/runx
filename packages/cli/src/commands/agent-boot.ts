/**
 * `ecf agent-boot` — dev bootstrap helper: sign an agent token with the
 * configured agentSecret (the SAME secret the running control plane uses) and
 * either print exportable env lines or directly run an in-process node agent.
 *
 *   ecf agent-boot --agent-id a1 --node-id n1                 # pool worker (print env)
 *   ecf agent-boot --agent-id a1 --node-id n1 --run           # pool worker (run here)
 *   ecf agent-boot --lease-id lease-x --epoch 1 --run         # elastic worker
 *
 * Elastic workers normally get this token via LaunchSpec.user_data
 * ({"ecf":"bootstrap-v1", lease_id, epoch, agent_token}) — this command is the
 * manual/dev equivalent (§11, §16).
 */
import { parseArgs } from "node:util";
import { signAgentToken } from "@ecf/contracts";
import { main as agentMain } from "@ecf/node-agent";
import { defaultControlPlaneUrl, loadConfig } from "../config.ts";
import { usageError } from "../context.ts";
import type { CommandContext } from "../context.ts";
import { installAgentFetchWorkarounds } from "../workarounds.ts";

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: "string" },
      cp: { type: "string" },
      "agent-id": { type: "string" },
      "node-id": { type: "string" },
      "lease-id": { type: "string" },
      epoch: { type: "string", default: "1" },
      run: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  const { config, warnings } = loadConfig(values.config, ctx.env);
  for (const w of warnings) ctx.stderr(`[ecf] warning: ${w}`);

  const leaseId = values["lease-id"] ?? values["node-id"] ?? "";
  const agentId = values["agent-id"] ?? leaseId;
  if (!agentId || agentId === "") {
    throw usageError("agent-boot requires --agent-id, or --node-id (pool worker), or --lease-id (elastic worker)");
  }
  const epoch = Number(values.epoch);
  if (!Number.isInteger(epoch) || epoch < 1) throw usageError(`--epoch must be an integer >= 1, got: ${values.epoch}`);

  const token = signAgentToken({ agent_id: agentId, lease_id: leaseId, epoch }, config.agentSecret);
  const cpUrl = values.cp ?? ctx.env.ECF_CP_URL ?? defaultControlPlaneUrl(config);

  if (!values.run) {
    // Print env assignments an operator can eval/export, then start `ecf agent`.
    ctx.stdout(`ECF_CONTROL_PLANE_URL=${cpUrl}`);
    ctx.stdout(`ECF_AGENT_TOKEN=${token}`);
    ctx.stdout(`ECF_AGENT_ID=${agentId}`);
    if (values["node-id"]) ctx.stdout(`ECF_ROLE=pool`);
    if (values["lease-id"]) ctx.stdout(`ECF_ROLE=elastic`);
    ctx.stdout(`ECF_EPOCH=${epoch}`);
    if (leaseId) ctx.stdout(`ECF_LEASE_ID=${leaseId}`);
    ctx.stdout("# start the agent with these env vars, e.g.:  ecf agent");
    return 0;
  }

  installAgentFetchWorkarounds(); // see workarounds.ts W1 (agent log body shape)
  const env: Record<string, string | undefined> = {
    ...ctx.env,
    ECF_CONTROL_PLANE_URL: cpUrl,
    ECF_AGENT_TOKEN: token,
    ECF_AGENT_ID: agentId,
    ECF_EPOCH: String(epoch),
    ECF_LEASE_ID: leaseId,
    // Explicit role: loadAgentConfig would otherwise derive "elastic" from the
    // non-empty lease slot (pool tokens carry the NODE id there).
    ECF_ROLE: values["node-id"] ? "pool" : "elastic",
  };
  ctx.stdout(`[ecf] booting agent ${agentId} (lease/node='${leaseId || "-"}', epoch ${epoch}) against ${cpUrl}`);
  await agentMain(env, []);
  return 0;
}
