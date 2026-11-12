/**
 * Shared MCP facade composition (#847 P1-C).
 *
 * The SAME tool set the standalone `ecf mcp` command serves — now mountable
 * INSIDE the serving CP process (`ecf serve --mcp-port` + ECF_MCP_TOKEN).
 * One process, one Store handle: MCP tool calls (agent_task_create ...) and
 * the in-process runner's atomic result publication can never contend for
 * the single-active SQLite admission, which is what forced the E3's
 * "stop MCP → publish → restart MCP" dance.
 */
import { AgentTaskOperations, WorkerOperations, defaultClock } from "@ecf/control-plane";
import { EcfError } from "@ecf/contracts";
import {
  createAgentTaskTools,
  createImageOperationTools,
  createWorkerOperationTools,
  createWorkerSshTools,
} from "@ecf/mcp";
import type { ImageOperationsPort, WorkerOperationsPort } from "@ecf/mcp";
import type { System } from "./compose.ts";
import { composeMcpImageBuildRunner } from "./mcp-image-build-runner.ts";
import type { McpImageBuildRunner } from "./mcp-image-build-runner.ts";
import { createQuarantineImageQualification, parseMcpQualificationBudget } from "./mcp-image-qualification.ts";
import { createQualifiedMcpImageBuilder } from "./mcp-image-qualified-builder.ts";
import { composeM02McpTools } from "./mcp-composition.ts";
import {
  composeWorkerSshGateway,
  parseWorkerSshGatewayEnv,
  unavailableWorkerSshGateway,
} from "./worker-ssh-gateway.ts";
import {
  createWorkerSshClient,
  parseWorkerSshControlPlaneEnv,
} from "./worker-ssh-client.ts";

export interface McpFacadeEnv {
  [key: string]: string | undefined;
}

export interface McpFacadeComposition {
  tools: ReturnType<typeof composeM02McpTools>;
  workerSshEnabled: boolean;
  workerSshStatus: string;
  imageBuildRunner: McpImageBuildRunner;
}

/** Structural port-injection surface (mirrors the standalone command's
 * M02OperationPorts without importing it — kept loose for composition). */
export interface McpFacadeTrustedPorts {
  imageTools?: readonly unknown[];
  workerTools?: readonly unknown[];
}

/**
 * Compose the full MCP tool set over an ALREADY-BUILT system (never a second
 * buildSystem — the store stays singular). Mirrors the standalone command's
 * composition exactly.
 */
export function composeMcpFacadeTools(
  system: System,
  env: McpFacadeEnv,
  tenant: string,
  trustedPorts?: McpFacadeTrustedPorts | null,
  options?: { servingControlPlane?: boolean },
): McpFacadeComposition {
  const imageOperations: ImageOperationsPort = system.cp.nodeImageOperations;
  const workerOperations = new WorkerOperations({
    store: system.cp.store,
    leases: system.cp.leases,
    offerEngine: system.offerEngine,
    config: system.cp.config,
    nodeImages: system.cp.nodeImages,
    ...(system.cp.agentBoot != null ? { agentBoot: system.cp.agentBoot } : {}),
  });
  // Operator-only per-VM spend limit; no MCP caller/config can enable paid effects.
  if (!options?.servingControlPlane && env.ECF_MCP_IMAGE_QUALIFICATION_MAX_CNY != null) {
    throw new EcfError("validation", "paid VM image qualification requires the heartbeat-serving ecf serve --mcp-port process");
  }
  const budget = options?.servingControlPlane ? parseMcpQualificationBudget(env) : null;
  const qualification = budget == null ? null : createQuarantineImageQualification({
    system, tenant, maxCny: budget,
    approvedRequestKey: env.ECF_MCP_IMAGE_QUALIFICATION_REQUEST_KEY ?? "",
  });
  // Qualified builds consume TWO temporary VMs (prepared source and
  // quarantined fresh-boot candidate). Split one explicit operator CNY ceiling
  // across the pair rather than treating the per-VM cap as a spending grant.
  const qualifiedBuildHost = budget == null || system.cp.agentTaskDispatch == null
    ? null : createQualifiedMcpImageBuilder({
      system, tenant, builderBudgetCny: budget / 2,
      approvedRequestKey: env.ECF_MCP_IMAGE_QUALIFICATION_REQUEST_KEY ?? "",
    });
  const imageBuildRunner = composeMcpImageBuildRunner({
    system,
    tenant,
    workerOperations,
    ...(qualification == null ? {} : { imageQualification: qualification }),
    ...(qualifiedBuildHost == null ? {} : { qualifiedBuildHost }),
  });
  const effectiveCell = system.effectiveCell?.profile;
  const imageTools = createImageOperationTools(imageOperations, tenant, {
    provider: effectiveCell?.provider ?? "",
    region: effectiveCell?.topology.region ?? "",
    schedule: imageBuildRunner.schedule,
  });
  const workerTools = createWorkerOperationTools(workerOperations, tenant);
  // A03: the task journal service binds to the SAME WorkerOperations lease
  // readback and CP Store — no provider access, no second journal.
  const agentTaskOperations = new AgentTaskOperations({
    store: system.cp.store,
    clock: defaultClock,
    leases: workerOperations,
  });
  const agentTaskTools = createAgentTaskTools(agentTaskOperations, tenant);
  const sshGatewayEnv = parseWorkerSshGatewayEnv(env);
  const sshControlPlaneEnv = parseWorkerSshControlPlaneEnv(env);
  const workerSshEnabled = sshGatewayEnv.state === "configured" &&
    sshControlPlaneEnv.state === "configured";
  const workerSshGateway = workerSshEnabled
    ? composeWorkerSshGateway({
        config: sshGatewayEnv.config,
        controlPlane: createWorkerSshClient(sshControlPlaneEnv.config),
        domain: { effective_tenant: tenant, deployment_id: system.cp.config.deployment },
        now: () => new Date().toISOString(),
      })
    : unavailableWorkerSshGateway(
        sshGatewayEnv.state === "absent"
          ? "operator Worker SSH Gateway configuration is absent (ECF_SSH_GATEWAY_* environment not set)"
          : sshGatewayEnv.state === "invalid"
            ? `operator Worker SSH Gateway configuration is invalid: ${sshGatewayEnv.reason}`
            : sshControlPlaneEnv.state === "invalid"
              ? `heartbeat-serving Worker SSH CP configuration is invalid: ${sshControlPlaneEnv.reason}`
              : "heartbeat-serving Worker SSH CP configuration is absent (ECF_WORKER_SSH_CP_* environment not set)",
      );
  const sshTools = createWorkerSshTools(workerSshGateway, tenant);
  const tools = composeM02McpTools(system.cp, {
    ...(trustedPorts ?? {}),
    imageTools: [...imageTools, ...((trustedPorts?.imageTools as typeof imageTools) ?? [])],
    workerTools: [...workerTools, ...sshTools, ...agentTaskTools, ...((trustedPorts?.workerTools as typeof workerTools) ?? [])],
  });
  return {
    tools,
    workerSshEnabled,
    workerSshStatus: workerSshEnabled
      ? `enabled (heartbeat-serving CP; operator Gateway ${sshGatewayEnv.config.id})`
      : "registered, typed-unavailable",
    imageBuildRunner,
  };
}

/** Validate the facade bearer exactly like the standalone command. */
export function parseMcpFacadeToken(env: McpFacadeEnv): string {
  const rawToken = env.ECF_MCP_TOKEN;
  if (rawToken == null || !/^[A-Za-z0-9_-]{32,256}$/.test(rawToken)) {
    throw new Error("ECF_MCP_TOKEN must be a protected, high-entropy base64url token (32..256 chars)");
  }
  return rawToken;
}

export type { WorkerOperations };
