/**
 * v0.6 E01 — Agent-side exact execution termination.
 *
 * This never sends an unrestricted PID/VM kill. Existing Environment owner,
 * Lease epoch, incarnation, container ID and ingress eligibility must all
 * match. A timeout/unverified teardown is AMBIGUOUS, not terminal success.
 */
import { V06ServiceExecutionControlSchema } from "../../contracts/src/v06-service.ts";
import type { V06ServiceExecutionControl } from "../../contracts/src/v06-service.ts";

export interface V06AgentServiceOwner {
  env_id: string; execution_id: string; owner_id: string;
  generation: number; lease_id: string; epoch: number;
  agent_incarnation_id: string; container_id: string;
  route_revoked: boolean;
}
export interface V06AgentStopPorts {
  observe: (envId: string) => Promise<V06AgentServiceOwner | null>;
  stopExactContainer: (containerId: string, deadline: string) => Promise<"EXITED" | "DRAINING" | "UNKNOWN">;
  verifyGone: (containerId: string) => Promise<boolean>;
  verifyGateRemoved: (containerId: string) => Promise<boolean>;
}
export async function stopV06AgentService(
  commandInput: unknown,
  ports: V06AgentStopPorts,
): Promise<"TERMINATED" | "DRAINING" | "AMBIGUOUS" | "STALE_OWNER"> {
  const c: V06ServiceExecutionControl = V06ServiceExecutionControlSchema.parse(commandInput);
  if (c.operation !== "DRAIN_AND_STOP") return "STALE_OWNER";
  const observed = await ports.observe(c.env_id);
  if (observed == null || !observed.route_revoked ||
      observed.env_id !== c.env_id || observed.execution_id !== c.execution_id ||
      observed.owner_id !== c.owner_id || observed.generation !== c.generation ||
      observed.lease_id !== c.lease_id || observed.epoch !== c.epoch ||
      observed.agent_incarnation_id !== c.agent_incarnation_id || observed.container_id.length === 0) {
    return "STALE_OWNER";
  }
  const result = await ports.stopExactContainer(observed.container_id, c.drain_deadline);
  if (result === "DRAINING") return "DRAINING";
  if (result !== "EXITED") return "AMBIGUOUS";
  // Protect against an ABA re-ownership between kill and verification.
  const after = await ports.observe(c.env_id);
  if (after != null && (after.container_id !== observed.container_id ||
      after.owner_id !== observed.owner_id || after.epoch !== observed.epoch ||
      after.agent_incarnation_id !== observed.agent_incarnation_id)) {
    return "AMBIGUOUS";
  }
  return await ports.verifyGone(observed.container_id) &&
    await ports.verifyGateRemoved(observed.container_id)
    ? "TERMINATED" : "AMBIGUOUS";
}
