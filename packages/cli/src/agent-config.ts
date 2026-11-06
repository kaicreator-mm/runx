/**
 * CLI-local programmatic AgentConfig construction (#802, Pipeline #347).
 *
 * The CLI is the composition root (§21): the e2e self-test, admin local
 * nodes and journey tests all build worker AgentConfigs in code, with agent
 * identity they resolved themselves (including `lease_id: null` for pool
 * agents). Hand-written object literals broke when C03 added defaulted
 * `worker_readiness_*` fields to the schema output type. This factory routes
 * every programmatic construction through the one authoritative contract —
 * `AgentConfigSchema.parse` — so zod applies all defaults and the fail-closed
 * trusted-Cell superRefine rules; future AgentConfig field additions can no
 * longer silently break @ecf/cli.
 *
 * `lease_id: null` is not valid schema input (`z.string().optional()`), so it
 * is omitted before parsing; the resolved identity (agent_id, role, epoch,
 * nullable lease) is reapplied to the parsed output, mirroring the identity
 * resolution in `loadAgentConfig`.
 */
import { AgentConfigSchema } from "@ecf/node-agent";
import type { AgentConfig, AgentConfigInput } from "@ecf/node-agent";

/** Schema input with the four identity fields already resolved. */
export type CreateAgentConfigInput = Omit<AgentConfigInput, "agent_id" | "role" | "epoch" | "lease_id"> &
  Pick<AgentConfig, "agent_id" | "role" | "epoch" | "lease_id">;

export function createAgentConfig(input: CreateAgentConfigInput): AgentConfig {
  const { agent_id, role, epoch, lease_id, ...rest } = input;
  const parsed = AgentConfigSchema.parse({
    ...rest,
    agent_id,
    role,
    epoch,
    ...(lease_id === null ? {} : { lease_id }),
  });
  return { ...parsed, agent_id, role, epoch, lease_id };
}
