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
import { createV06StoreServiceStartPorts, preflightV06ServiceReadmission, readmitV06ServiceOnReplacementOwner, startV06ExistingEnvironmentService } from "./v06-service-start.ts";

const Input = z.object({
  service_id: z.string().min(1).max(128),
  environment_id: z.string().min(1).max(128),
  revision_id: z.string().min(1).max(128),
  profile_ref: z.string().min(1).max(128),
}).strict();

export function createV06ServiceStartCommand(deps: {
  store: SqliteStore;
  environments: Pick<EnvironmentService, "get" | "claimOperation" | "completeOperation">;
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
    // An existing Service record is not an automatic refusal: the bounded
    // re-admission path decides whether the admitted owner is verifiably
    // ended and this request names a current replacement owner.
    const existingService = deps.store.getV06ProductRecord({
      effective_tenant: principal.tenant, record_kind: "service", record_id: x.service_id,
    }) ?? null;
    const owner = deps.store.getEnvironmentOwner(env.current_owner_id);
    const allocation = deps.store.findLiveAllocation("environment", env.env_id, env.generation);
    const allocRef = allocation == null ? null : allocationRefFromRecord(allocation);
    if (owner == null || owner.ended_at != null || owner.owner_id !== env.current_owner_id ||
        owner.env_id !== env.env_id || owner.generation !== env.generation ||
        owner.allocation.kind !== "lease" || allocation?.owner_id !== owner.owner_id ||
        allocRef?.kind !== "lease" || allocRef.lease_id !== owner.allocation.lease_id ||
        allocRef.epoch !== owner.allocation.epoch) return unavailable();
    // Re-admission preflight runs BEFORE any claim/profile effect: a Service
    // whose admitted Lease is still live (or that is not in a replaceable
    // READY state) is refused here, so a hijack/replay attempt leaves zero
    // Environment operation residue. The post-claim effect re-checks the same
    // gate against concurrent drift.
    if (existingService != null &&
        preflightV06ServiceReadmission({
          service_id: x.service_id, tenant: principal.tenant,
          replacement_owner_id: owner.owner_id,
          replacement_lease_id: allocRef.lease_id, replacement_epoch: allocRef.epoch,
        }, { store: deps.store }).state === "BLOCKED") return unavailable();
    const execution = await deps.approvedProfile(x.profile_ref, env.revision_id);
    if (execution == null) return unavailable();
    const claim = deps.environments.claimOperation(
      principal, env.env_id, "EXECUTE", key, req.input_fingerprint, version,
    );
    if (claim.kind !== "created" || claim.operationToken == null) return unavailable();
    const startInput = {
      service: {
        service_id: x.service_id, environment_id: x.environment_id,
        oci_runtime_revision_ref: x.revision_id, desired_state: "RUNNING" as const,
        execution_id: null, owner_id: null, generation: null,
        admitted_owner_lease_id: null, admitted_owner_epoch: null,
        agent_incarnation_id: null, observed_health: "UNKNOWN" as const,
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
    };
    const startDeps = {
      registry: deps.registry, store: deps.store,
      ports: createV06StoreServiceStartPorts(deps.store, principal),
    };
    const ambiguous = (): V06CommandOutcome => ({
      operation_id: claim.operation.op_id, phase: "AMBIGUOUS", observed_at: deps.now(),
      error: { code: "AMBIGUOUS", safe_message: "provider state unknown" },
    });
    const releaseBeforeQueue = (reason: string): boolean => {
      try {
        deps.environments.completeOperation(
          principal, startInput.fence, "FAILED", undefined, reason,
        );
        return true;
      } catch {
        return false;
      }
    };
    let outcome: Awaited<ReturnType<typeof startV06ExistingEnvironmentService>>;
    try {
      // Both start functions catch all errors after queueExecute is attempted.
      // An escaping exception therefore predates this attempt's ENV003 effect.
      outcome = existingService == null
        ? await startV06ExistingEnvironmentService(startInput, startDeps)
        : await readmitV06ServiceOnReplacementOwner(startInput, startDeps);
    } catch {
      if (!releaseBeforeQueue("pre-queue Service admission unavailable")) return ambiguous();
      return { ...unavailable(), operation_id: claim.operation.op_id };
    }
    if (outcome.state === "BLOCKED" || outcome.state === "RECONCILE") {
      if (!releaseBeforeQueue(outcome.reason)) return ambiguous();
      // Completing this unqueued operation cannot erase a prior ambiguous
      // effect receipt: report reconciliation rather than a definitive FAIL.
      return outcome.state === "RECONCILE"
        ? ambiguous()
        : { ...unavailable(), operation_id: claim.operation.op_id };
    }
    return outcome.state === "QUEUED"
      ? { operation_id: claim.operation.op_id, resource_ref: x.service_id,
          phase: "ADMITTED", observed_at: deps.now() }
      : ambiguous();
  };
}
