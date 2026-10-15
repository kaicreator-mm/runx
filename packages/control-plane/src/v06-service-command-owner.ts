/**
 * CJ6 B1a: a Service START may enter the existing ENV003 command channel
 * only after an Environment-owned EXECUTE claim and pinned Lease observation.
 * This function owns no scheduler and never reports Service READY.
 */
import { z } from "zod";
import type { ExecutionSpec } from "@ecf/contracts";
import type { V06CommandOutcome, V06EffectiveContext } from "../../contracts/src/v06-command.ts";
import type { EnvironmentService } from "./environments.ts";
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";
import type { SqliteStore } from "./store/sqlite.ts";
import { allocationRefFromRecord } from "./environment-agent-registry.ts";
import { createV06StoreServiceStartPorts, startV06ExistingEnvironmentService } from "./v06-service-start.ts";

const Input = z.object({
  service_id: z.string().min(1).max(128),
  environment_id: z.string().min(1).max(128),
  revision_id: z.string().min(1).max(128),
  profile_ref: z.string().min(1).max(128),
}).strict();

export function createV06ServiceStartCommand(deps: {
  store: SqliteStore;
  environments: Pick<EnvironmentService, "get" | "claimOperation">;
  registry: Pick<EnvironmentAgentRegistry, "queueExecute">;
  approvedProfile: (ref: string, revision: string) => Promise<ExecutionSpec | null>;
  now: () => string;
}) {
  return async (req: {
    input: unknown; expected_revision: string | undefined;
    context: V06EffectiveContext; input_fingerprint: string;
  }): Promise<V06CommandOutcome> => {
    const x = Input.parse(req.input);
    const principal = { tenant: req.context.effective_tenant, isAdmin: false };
    const version = Number(req.expected_revision);
    const key = req.context.idempotency_key;
    const id = `service-start:${x.service_id}`;
    const unavailable = (): V06CommandOutcome => ({
      operation_id: id, phase: "FAILED", observed_at: deps.now(),
      error: { code: "UNAVAILABLE", safe_message: "resource unavailable" },
    });
    if (req.expected_revision == null || !/^(0|[1-9][0-9]*)$/.test(req.expected_revision) ||
        !Number.isSafeInteger(version) || key == null) return unavailable();
    const env = deps.environments.get(principal, x.environment_id);
    if (env == null || env.state !== "READY" || env.tenant !== principal.tenant ||
        env.revision_id !== x.revision_id || env.state_version !== version ||
        env.current_owner_id == null) return unavailable();
    if (deps.store.getV06ProductRecord({
      effective_tenant: principal.tenant, record_kind: "service", record_id: x.service_id,
    }) != null) return unavailable();
    const owner = deps.store.getEnvironmentOwner(env.current_owner_id);
    const allocation = deps.store.findLiveAllocation("environment", env.env_id, env.generation);
    const allocRef = allocation == null ? null : allocationRefFromRecord(allocation);
    if (owner == null || owner.ended_at != null || owner.owner_id !== env.current_owner_id ||
        owner.env_id !== env.env_id || owner.generation !== env.generation ||
        owner.allocation.kind !== "lease" || allocation?.owner_id !== owner.owner_id ||
        allocRef?.kind !== "lease" || allocRef.lease_id !== owner.allocation.lease_id ||
        allocRef.epoch !== owner.allocation.epoch) return unavailable();
    const execution = await deps.approvedProfile(x.profile_ref, env.revision_id);
    if (execution == null) return unavailable();
    const claim = deps.environments.claimOperation(
      principal, env.env_id, "EXECUTE", key, req.input_fingerprint, version,
    );
    if (claim.kind !== "created" || claim.operationToken == null) return unavailable();
    const outcome = await startV06ExistingEnvironmentService({
      service: {
        service_id: x.service_id, environment_id: x.environment_id,
        oci_runtime_revision_ref: x.revision_id, desired_state: "RUNNING",
        execution_id: null, owner_id: null, generation: null,
        admitted_owner_lease_id: null, admitted_owner_epoch: null,
        agent_incarnation_id: null, observed_health: "UNKNOWN",
      },
      tenant: principal.tenant, principal,
      fence: {
        envId: env.env_id, opId: claim.operation.op_id,
        operationToken: claim.operationToken,
        generation: claim.environment.generation,
        stateVersion: claim.environment.state_version,
        ownerId: claim.environment.current_owner_id ?? null,
      },
      allocation: allocRef, execution_spec: execution,
      expected_lease_id: allocRef.lease_id, expected_epoch: allocRef.epoch,
      control_key: key, now: deps.now,
    }, {
      registry: deps.registry, store: deps.store,
      ports: createV06StoreServiceStartPorts(deps.store, principal),
    });
    return outcome.state === "QUEUED"
      ? { operation_id: claim.operation.op_id, resource_ref: x.service_id,
          phase: "ADMITTED", observed_at: deps.now() }
      : { operation_id: claim.operation.op_id, phase: "AMBIGUOUS", observed_at: deps.now(),
          error: { code: "AMBIGUOUS", safe_message: "provider state unknown" } };
  };
}
