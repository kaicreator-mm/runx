/**
 * ENV001 Environment Contract tests — one block per TEST_MATRIX.yaml id
 * (execution pack v0.4-ENV001-615dadd0-E1). Imports ../src/environment.ts
 * directly (Phase A does not touch index.ts).
 *
 * Scope: pure schemas/predicates only; proves no Store/lease/provider/runner/
 * network behavior.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  admitEnvironmentOperation,
  admitOwnerAttachment,
  AllocationConsumerSchema,
  canAutoReplayEnvironmentCommand,
  checkEnvironmentFence,
  commandFenceFields,
  createTerminalState,
  EnvironmentCapabilityDescriptorSchema,
  EnvironmentCommandEnvelopeSchema,
  EnvironmentExecutionSchema,
  EnvironmentIdleFactsSchema,
  environmentAuthority,
  EnvironmentOperationSchema,
  EnvironmentResultEnvelopeSchema,
  EnvironmentSchema,
  environmentOperationInputHash,
  isAllocationTerminal,
  isEnvironmentIdle,
  isExecutionTerminal,
  isExecutionIdle,
  negotiateAgentWorkload,
  negotiateEnvironmentCapability,
  releaseEffectsInvocable,
  releaseTerminalState,
  resolveEnvironmentIdempotency,
  resultFenceFields,
  resumeTerminalState,
  RuntimeOwnerSchema,
  timeoutAdmitsConcurrentWriter,
  classifyEnvironmentLoss,
  type Environment,
  type EnvironmentCommandEnvelope,
  type EnvironmentExecution,
  type EnvironmentOperation,
  type EnvironmentResultEnvelope,
  type RuntimeOwner,
} from "../src/environment.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeEnvironment(overrides: Partial<Environment> = {}): Environment {
  return EnvironmentSchema.parse({
    env_id: "env-001",
    tenant: "tenant-a",
    revision_id: "rev-opaque-1",
    workspace_contract: { root: "/workspace", contract_version: "ws-contract-1" },
    compute: { cpu: 2, memory_gib: 4, max_seconds: 3600 },
    state: "READY",
    generation: 1,
    state_version: 3,
    current_owner_id: "owner-1",
    ...overrides,
  });
}

function makeOwner(overrides: Partial<RuntimeOwner> = {}): RuntimeOwner {
  return RuntimeOwnerSchema.parse({
    owner_id: "owner-1",
    env_id: "env-001",
    generation: 1,
    allocation: { kind: "lease", lease_id: "lease-1", epoch: 3 },
    node_id: "node-1",
    agent_incarnation_id: "inc-1",
    materialization_id: "mat-1",
    actual_digest: "registry.internal/app@sha256:abc123",
    workspace_instance: "wsi-1",
    capability_id: "cap-1",
    enforcer_id: "enf-1",
    ...overrides,
  });
}

function makeExecution(overrides: Partial<EnvironmentExecution> = {}): EnvironmentExecution {
  return EnvironmentExecutionSchema.parse({
    execution_id: "exec-1",
    env_id: "env-001",
    owner_id: "owner-1",
    generation: 1,
    agent_incarnation_id: "inc-1",
    op_id: "op-1",
    spec: { command: ["echo", "hi"], timeout_seconds: 60, side_effects: "external" },
    ...overrides,
  });
}

function makeOperation(overrides: Partial<EnvironmentOperation> = {}): EnvironmentOperation {
  return EnvironmentOperationSchema.parse({
    op_id: "op-1",
    env_id: "env-001",
    expected_generation: 1,
    expected_state_version: 3,
    kind: "EXECUTE",
    idempotency_key: "key-1",
    input_hash: environmentOperationInputHash({ command: ["echo", "hi"] }),
    ...overrides,
  });
}

function makeCommandEnvelope(overrides: Partial<EnvironmentCommandEnvelope> = {}): EnvironmentCommandEnvelope {
  return EnvironmentCommandEnvelopeSchema.parse({
    envelope: "environment-command",
    env_id: "env-001",
    generation: 1,
    owner_id: "owner-1",
    agent_incarnation_id: "inc-1",
    op_id: "op-1",
    execution_id: "exec-1",
    lease: { lease_id: "lease-1", epoch: 3 },
    command: { command: ["true"], timeout_seconds: 10 },
    ...overrides,
  });
}

function makeResultEnvelope(overrides: Partial<EnvironmentResultEnvelope> = {}): EnvironmentResultEnvelope {
  return EnvironmentResultEnvelopeSchema.parse({
    envelope: "environment-result",
    env_id: "env-001",
    generation: 1,
    owner_id: "owner-1",
    agent_incarnation_id: "inc-1",
    op_id: "op-1",
    execution_id: "exec-1",
    lease: { lease_id: "lease-1", epoch: 3 },
    status: "TERMINAL",
    exit_code: 0,
    ...overrides,
  });
}

/** READY env running one STARTED execution under op-1/exec-1 (full authority). */
function runningFixture(): {
  env: Environment;
  owner: RuntimeOwner;
  execution: EnvironmentExecution;
} {
  const env = makeEnvironment({ active_operation_id: "op-1" });
  const owner = makeOwner();
  const execution = makeExecution({ status: "STARTED" });
  return { env, owner, execution };
}

// ---------------------------------------------------------------------------
// Positive
// ---------------------------------------------------------------------------

describe("ENV001-P01 durable identity survives owner replacement", () => {
  it("env_id is unchanged across owner end + new owner with fresh generation", () => {
    const env = makeEnvironment();
    const ownerA = makeOwner({ owner_id: "owner-1", generation: 1 });
    expect(RuntimeOwnerSchema.safeParse(ownerA).success).toBe(true);

    // Owner A ends (exact release); environment record itself is untouched.
    const endedA = makeOwner({ owner_id: "owner-1", generation: 1, ended_at: "2026-10-02T00:00:00Z" });
    const envAfterEnd = makeEnvironment({ current_owner_id: null });
    expect(envAfterEnd.env_id).toBe(env.env_id);

    // New owner B with fresh generation attaches; both records validate.
    const ownerB = makeOwner({ owner_id: "owner-2", generation: 2 });
    expect(RuntimeOwnerSchema.safeParse(endedA).success).toBe(true);
    expect(RuntimeOwnerSchema.safeParse(ownerB).success).toBe(true);
    expect(ownerB.env_id).toBe(env.env_id);
    expect(EnvironmentSchema.safeParse(makeEnvironment({ current_owner_id: "owner-2", generation: 2 })).success).toBe(true);
  });
});

describe("ENV001-P02 lifecycle admission happy paths", () => {
  it("Create is admitted with no existing environment", () => {
    expect(admitEnvironmentOperation(undefined, "CREATE")).toEqual({ admitted: true });
  });

  it("Execute is admitted on READY idle with a live owner", () => {
    const env = makeEnvironment();
    expect(admitEnvironmentOperation(env, "EXECUTE")).toEqual({ admitted: true });
  });

  it("Save is admitted on READY idle for the current owner", () => {
    const env = makeEnvironment();
    expect(admitEnvironmentOperation(env, "SAVE", makeExecution({ status: "TERMINAL" }))).toEqual({ admitted: true });
    expect(admitEnvironmentOperation(env, "SAVE")).toEqual({ admitted: true });
  });

  it("Release is admitted from READY idle", () => {
    expect(admitEnvironmentOperation(makeEnvironment(), "RELEASE")).toEqual({ admitted: true });
  });

  it("Resume is admitted from RELEASED with a pinned current checkpoint", () => {
    const env = makeEnvironment({ state: "RELEASED", current_owner_id: null, current_checkpoint_id: "chk-9" });
    expect(admitEnvironmentOperation(env, "RESUME")).toEqual({ admitted: true });
  });

  it("Delete is admitted from idle READY or RELEASED", () => {
    expect(admitEnvironmentOperation(makeEnvironment(), "DELETE")).toEqual({ admitted: true });
    expect(admitEnvironmentOperation(makeEnvironment({ state: "RELEASED", current_owner_id: null }), "DELETE")).toEqual({ admitted: true });
  });

  it("Create reaches READY only after owner/image/root/enforcer verification", () => {
    expect(
      createTerminalState({ owner_verified: true, image_verified: true, root_verified: true, enforcer_ready: true }),
    ).toBe("READY");
    expect(
      createTerminalState({ owner_verified: true, image_verified: true, root_verified: true, enforcer_ready: false }),
    ).toBe("CREATING");
    expect(
      createTerminalState({ owner_verified: false, image_verified: true, root_verified: true, enforcer_ready: true }),
    ).toBe("CREATING");
  });
});

describe("ENV001-P03 opaque revision reference", () => {
  it("revision_id is accepted as an opaque id", () => {
    const env = makeEnvironment({ revision_id: "rev-any-opaque-string" });
    expect(env.revision_id).toBe("rev-any-opaque-string");
    expect(EnvironmentSchema.safeParse(env).success).toBe(true);
  });

  it("module has no import of RT001/runtime-revision types", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/environment.ts", import.meta.url)), "utf8");
    const importLines = src.split("\n").filter((l) => /^\s*import\b/.test(l));
    for (const line of importLines) {
      expect(line).not.toMatch(/runtime/);
    }
    expect(src).not.toMatch(/RuntimeRevision/);
  });
});

describe("ENV001-P04 current envelope and capability shapes", () => {
  it("command envelope validates and matches current authority", () => {
    const { env, owner, execution } = runningFixture();
    const envelope = makeCommandEnvelope();
    const verdict = checkEnvironmentFence(
      environmentAuthority(env, owner, execution),
      commandFenceFields(envelope),
    );
    expect(verdict).toEqual({ ok: true });
  });

  it("result envelope validates and matches current authority", () => {
    const { env, owner } = runningFixture();
    const envelope = makeResultEnvelope({ status: "TERMINAL" });
    // The result is delivered while the execution is still STARTED; the
    // envelope itself carries the terminal transition.
    const verdict = checkEnvironmentFence(
      environmentAuthority(env, owner, makeExecution({ status: "STARTED" })),
      resultFenceFields(envelope),
    );
    expect(verdict).toEqual({ ok: true });
  });

  it("capability descriptor round-trips", () => {
    const descriptor = EnvironmentCapabilityDescriptorSchema.parse({
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: "ws-contract-1",
      tuples: [{ platform: "linux/amd64", network_enforcer: "nft-gate-v2" }],
    });
    const reparsed = EnvironmentCapabilityDescriptorSchema.parse(JSON.parse(JSON.stringify(descriptor)));
    expect(reparsed).toEqual(descriptor);
  });
});

describe("ENV001-P05 same key same input observes same operation", () => {
  it("idempotency predicate returns the existing op for identical key + hash", () => {
    const op = makeOperation();
    const verdict = resolveEnvironmentIdempotency(op, {
      idempotency_key: "key-1",
      input_hash: op.input_hash,
    });
    expect(verdict).toEqual({ kind: "observe_existing", op });
  });

  it("input hash is deterministic for identical input", () => {
    expect(environmentOperationInputHash({ a: 1, b: [2, 3] })).toBe(
      environmentOperationInputHash({ b: [2, 3], a: 1 }),
    );
  });
});

describe("ENV001-P06 typed allocation consumer", () => {
  it("validates the Job and Environment discriminated union", () => {
    const job = AllocationConsumerSchema.parse({
      consumer_kind: "job",
      job_id: "job-1",
      lease_id: "lease-9",
      epoch: 1,
    });
    expect(job.consumer_kind).toBe("job");

    const envConsumer = AllocationConsumerSchema.parse({
      consumer_kind: "environment",
      env_id: "env-001",
      owner_id: "owner-1",
      generation: 1,
      allocation: { kind: "fixed_pool", allocation_id: "res-1" },
    });
    expect(envConsumer.consumer_kind).toBe("environment");
  });

  it("Environment consumer references env/owner identity, not a Job row", () => {
    const envConsumer = AllocationConsumerSchema.parse({
      consumer_kind: "environment",
      env_id: "env-001",
      owner_id: "owner-1",
      generation: 1,
      allocation: { kind: "lease", lease_id: "lease-1", epoch: 3 },
    });
    expect(envConsumer).not.toHaveProperty("job_id");
    expect("job_id" in envConsumer).toBe(false);
  });
});

describe("ENV001-P07 legacy Job flow unaffected by capability negotiation", () => {
  const request = {
    workspace_contract_version: "ws-contract-1",
    platform: "linux/amd64",
    network_enforcer: "nft-gate-v2",
  };

  it("legacy agent without descriptor is rejected for Environment work, accepted for Job work", () => {
    const verdict = negotiateAgentWorkload(undefined, request);
    expect(verdict.job.accepted).toBe(true);
    expect(verdict.environment.supported).toBe(false);
    expect(verdict.environment).toMatchObject({ outcome: "unsupported" });
  });

  it("capable agent is accepted for both", () => {
    const verdict = negotiateAgentWorkload(
      {
        protocol: "runx-environment",
        protocol_version: "1",
        workspace_contract_version: "ws-contract-1",
        tuples: [{ platform: "linux/amd64", network_enforcer: "nft-gate-v2" }],
      },
      request,
    );
    expect(verdict).toEqual({ job: { accepted: true }, environment: { supported: true } });
  });
});

// ---------------------------------------------------------------------------
// Negative
// ---------------------------------------------------------------------------

describe("ENV001-N01 two live owners rejected", () => {
  it("refuses a second live owner for the same environment", () => {
    const env = makeEnvironment({ current_owner_id: "owner-1" });
    const second = admitOwnerAttachment(env, makeOwner({ owner_id: "owner-2", generation: 1 }));
    expect(second).toMatchObject({ admitted: false, outcome: "conflict" });
  });

  it("admits replacement only after the previous owner ended", () => {
    const env = makeEnvironment({ current_owner_id: null });
    expect(admitOwnerAttachment(env, makeOwner({ owner_id: "owner-2", generation: 2 }))).toEqual({ admitted: true });
    const endedCandidate = makeOwner({ owner_id: "owner-2", generation: 2, ended_at: "2026-10-02T00:00:00Z" });
    expect(admitOwnerAttachment(env, endedCandidate)).toMatchObject({ admitted: false, outcome: "denied" });
  });
});

describe("ENV001-N02 two active operations rejected", () => {
  it("refuses every operation kind while another operation is active", () => {
    const env = makeEnvironment({ active_operation_id: "op-busy" });
    for (const kind of ["EXECUTE", "SAVE", "RELEASE", "RESUME", "DELETE"] as const) {
      expect(admitEnvironmentOperation(env, kind)).toMatchObject({ admitted: false, outcome: "conflict" });
    }
  });
});

describe("ENV001-N03 two concurrent commands rejected", () => {
  it("P0: one command at a time", () => {
    const env = makeEnvironment();
    expect(admitEnvironmentOperation(env, "EXECUTE", makeExecution({ status: "STARTED" }))).toMatchObject({
      admitted: false,
      outcome: "conflict",
    });
    expect(admitEnvironmentOperation(env, "EXECUTE", makeExecution({ status: "ACCEPTED" }))).toMatchObject({
      admitted: false,
      outcome: "conflict",
    });
    expect(admitEnvironmentOperation(env, "EXECUTE", makeExecution({ status: "TERMINAL" }))).toEqual({ admitted: true });
  });
});

describe("ENV001-N04 execute while transition", () => {
  it("Execute is refused during SAVING/RELEASING/RESUMING/DELETING/CREATING", () => {
    for (const state of ["SAVING", "RELEASING", "RESUMING", "DELETING", "CREATING"] as const) {
      const env = makeEnvironment({ state });
      expect(admitEnvironmentOperation(env, "EXECUTE")).toMatchObject({ admitted: false, outcome: "denied" });
    }
  });
});

describe("ENV001-N05 save while running", () => {
  it("Save is refused while an execution is not idle", () => {
    const env = makeEnvironment();
    expect(admitEnvironmentOperation(env, "SAVE", makeExecution({ status: "STARTED" }))).toMatchObject({
      admitted: false,
      outcome: "denied",
    });
    expect(admitEnvironmentOperation(env, "SAVE", makeExecution({ status: "AMBIGUOUS" }))).toMatchObject({
      admitted: false,
      outcome: "denied",
    });
  });
});

describe("ENV001-N06 duplicate key changed input", () => {
  it("same idempotency key with a different input hash conflicts, never a new op", () => {
    const op = makeOperation();
    const verdict = resolveEnvironmentIdempotency(op, {
      idempotency_key: "key-1",
      input_hash: environmentOperationInputHash({ command: ["different"] }),
    });
    expect(verdict).toEqual({ kind: "conflict", existing: op });
  });
});

describe("ENV001-N07 stale fencing fields", () => {
  it("each wrong field is independently rejected (all fields must match)", () => {
    const { env, owner, execution } = runningFixture();
    const authority = environmentAuthority(env, owner, execution);

    const mutations: Array<[string, Partial<ReturnType<typeof commandFenceFields>>]> = [
      ["generation", { generation: 2 }],
      ["owner", { owner_id: "owner-x" }],
      ["agent incarnation", { agent_incarnation_id: "inc-x" }],
      ["lease epoch", { lease: { lease_id: "lease-1", epoch: 2 } }],
      ["lease identity", { lease: { lease_id: "lease-x", epoch: 3 } }],
      ["op id", { op_id: "op-x" }],
      ["execution id", { execution_id: "exec-x" }],
    ];
    for (const [name, mutation] of mutations) {
      const fields = { ...commandFenceFields(makeCommandEnvelope()), ...mutation };
      const verdict = checkEnvironmentFence(authority, fields);
      expect(verdict.ok, `expected rejection for wrong ${name}`).toBe(false);
      if (!verdict.ok) expect(verdict.outcome).toBe("denied");
    }
  });

  it("lease presence must match the authority (pool owner rejects lease envelopes)", () => {
    const poolOwner = makeOwner({ allocation: { kind: "fixed_pool", allocation_id: "res-1" } });
    const env = makeEnvironment({ active_operation_id: "op-1" });
    const authority = environmentAuthority(env, poolOwner, makeExecution({ status: "STARTED" }));
    expect(authority.lease).toBeNull();
    const verdict = checkEnvironmentFence(authority, commandFenceFields(makeCommandEnvelope()));
    expect(verdict.ok).toBe(false);
  });
});

describe("ENV001-N08 callback after Delete", () => {
  it("tombstoned environment rejects every later command/result/execute/save/release/resume", () => {
    const tombstone = makeEnvironment({ state: "DELETED", deleted_at: "2026-10-02T00:00:00Z", current_owner_id: null });
    for (const kind of ["EXECUTE", "SAVE", "RELEASE", "RESUME", "DELETE"] as const) {
      expect(admitEnvironmentOperation(tombstone, kind)).toMatchObject({ admitted: false, outcome: "denied" });
    }
    const owner = makeOwner({ ended_at: "2026-10-02T00:00:00Z" });
    const authority = environmentAuthority(tombstone, owner, undefined);
    expect(checkEnvironmentFence(authority, resultFenceFields(makeResultEnvelope())).ok).toBe(false);
    expect(checkEnvironmentFence(authority, commandFenceFields(makeCommandEnvelope())).ok).toBe(false);
  });
});

describe("ENV001-N09 unsupported Environment capability", () => {
  const request = {
    workspace_contract_version: "ws-contract-1",
    platform: "linux/amd64",
    network_enforcer: "nft-gate-v2",
  };

  it("incompatible protocol version is rejected before allocation/READY", () => {
    const verdict = negotiateEnvironmentCapability(
      {
        protocol: "runx-environment",
        protocol_version: "0",
        workspace_contract_version: "ws-contract-1",
        tuples: [{ platform: "linux/amd64", network_enforcer: "nft-gate-v2" }],
      },
      request,
    );
    expect(verdict.supported).toBe(false);
  });

  it("missing tuple / wrong contract version is rejected", () => {
    const missingTuple = negotiateEnvironmentCapability(
      {
        protocol: "runx-environment",
        protocol_version: "1",
        workspace_contract_version: "ws-contract-1",
        tuples: [{ platform: "linux/arm64", network_enforcer: "nft-gate-v2" }],
      },
      request,
    );
    expect(missingTuple.supported).toBe(false);

    const wrongContract = negotiateEnvironmentCapability(
      {
        protocol: "runx-environment",
        protocol_version: "1",
        workspace_contract_version: "ws-contract-0",
        tuples: [{ platform: "linux/amd64", network_enforcer: "nft-gate-v2" }],
      },
      request,
    );
    expect(wrongContract.supported).toBe(false);
  });

  it("legacy agent is rejected for Environment allocation before READY", () => {
    expect(negotiateEnvironmentCapability(undefined, request).supported).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Failure oracle
// ---------------------------------------------------------------------------

describe("ENV001-F01 command terminal does not free Environment reservation", () => {
  it("execution-terminal is distinct from allocation-terminal", () => {
    const terminal = makeExecution({ status: "TERMINAL" });
    const ambiguous = makeExecution({ status: "AMBIGUOUS" });
    expect(isExecutionTerminal(terminal)).toBe(true);
    expect(isExecutionTerminal(ambiguous)).toBe(true);
    expect(isExecutionTerminal(makeExecution({ status: "STARTED" }))).toBe(false);

    // A terminal command leaves the owner allocation attached.
    const owner = makeOwner();
    expect(isAllocationTerminal(owner)).toBe(false);
    expect(isExecutionIdle(terminal)).toBe(true);
    // Allocation frees only through exact ownership release.
    expect(isAllocationTerminal(makeOwner({ ended_at: "2026-10-02T00:00:00Z" }))).toBe(true);
  });
});

describe("ENV001-F02 shell parent exit is not quiescence", () => {
  it("idle requires reaped descendants, reaped container and gate teardown", () => {
    const parentExitedAlone = EnvironmentIdleFactsSchema.parse({
      shell_parent_exited: true,
      owned_descendants_reaped: false,
      owned_container_reaped: false,
      gate_torn_down: false,
    });
    expect(isEnvironmentIdle(parentExitedAlone)).toBe(false);

    const full = EnvironmentIdleFactsSchema.parse({
      shell_parent_exited: true,
      owned_descendants_reaped: true,
      owned_container_reaped: true,
      gate_torn_down: true,
    });
    expect(isEnvironmentIdle(full)).toBe(true);

    const missingGate = { ...full, gate_torn_down: false };
    expect(isEnvironmentIdle(missingGate)).toBe(false);
  });
});

describe("ENV001-F03 stale replacement result cannot mutate", () => {
  it("result from a previous owner/generation/incarnation is rejected", () => {
    const { env, owner, execution } = runningFixture();
    const authority = environmentAuthority(env, owner, execution);

    const staleGeneration = resultFenceFields(makeResultEnvelope({ generation: 2 }));
    const staleOwner = resultFenceFields(makeResultEnvelope({ owner_id: "owner-0" }));
    const staleIncarnation = resultFenceFields(makeResultEnvelope({ agent_incarnation_id: "inc-0" }));
    for (const [name, fields] of [
      ["generation", staleGeneration],
      ["owner", staleOwner],
      ["incarnation", staleIncarnation],
    ] as const) {
      const verdict = checkEnvironmentFence(authority, fields);
      expect(verdict.ok, `expected rejection of stale ${name} result`).toBe(false);
    }
  });
});

describe("ENV001-F04 loss is not RELEASED and not replay authority", () => {
  it("owner loss maps to unavailable, never RELEASED", () => {
    const verdict = classifyEnvironmentLoss({ owner_lost: true, side_effects: "idempotent" });
    expect(verdict.outcome).toBe("unavailable");
    expect(verdict.auto_replay).toBe(false);
  });

  it("agent incarnation loss maps to interrupted", () => {
    expect(classifyEnvironmentLoss({ agent_incarnation_lost: true, side_effects: "none" }).outcome).toBe("interrupted");
  });

  it("ambiguous side-effect command is never auto-replayed", () => {
    const verdict = classifyEnvironmentLoss({ response_lost: true, side_effects: "external" });
    expect(verdict.outcome).toBe("ambiguous");
    expect(verdict.auto_replay).toBe(false);
    expect(canAutoReplayEnvironmentCommand()).toBe(false);
  });
});

describe("ENV001-F05 failed Save implies zero release effects", () => {
  it("release effects are invocable only after a committed Save", () => {
    expect(releaseEffectsInvocable(true)).toBe(false);
    expect(releaseEffectsInvocable(false)).toBe(true);
  });

  it("failed Save returns to READY with the owner retained", () => {
    expect(releaseTerminalState({ save_failed: true, checkpoint_committed: false, ownership_released: false })).toBe("READY");
  });
});

describe("ENV001-F06 release uncertainty stays RELEASING", () => {
  it("committed checkpoint + uncertain release effect is non-terminal", () => {
    expect(
      releaseTerminalState({ save_failed: false, checkpoint_committed: true, ownership_released: false }),
    ).toBe("RELEASING");
    expect(
      releaseTerminalState({ save_failed: false, checkpoint_committed: false, ownership_released: false }),
    ).toBe("RELEASING");
  });

  it("no new execution is admitted while RELEASING", () => {
    const env = makeEnvironment({ state: "RELEASING" });
    expect(admitEnvironmentOperation(env, "EXECUTE")).toMatchObject({ admitted: false });
  });

  it("verified closure reaches RELEASED", () => {
    expect(
      releaseTerminalState({ save_failed: false, checkpoint_committed: true, ownership_released: true }),
    ).toBe("RELEASED");
  });
});

describe("ENV001-F07 resume never READY before restore verification", () => {
  it("stays RESUMING until restore + currentness + enforcer facts hold", () => {
    expect(resumeTerminalState({ restore_verified: false, currentness_verified: true, enforcer_ready: true })).toBe("RESUMING");
    expect(resumeTerminalState({ restore_verified: true, currentness_verified: false, enforcer_ready: true })).toBe("RESUMING");
    expect(resumeTerminalState({ restore_verified: true, currentness_verified: true, enforcer_ready: false })).toBe("RESUMING");
    expect(resumeTerminalState({ restore_verified: true, currentness_verified: true, enforcer_ready: true })).toBe("READY");
  });
});

describe("ENV001-F08 timeout never authorizes a new writer", () => {
  it("elapsed/timeout input alone cannot admit a concurrent operation or replay", () => {
    expect(timeoutAdmitsConcurrentWriter()).toBe(false);
  });

  it("an ambiguous previous command still blocks a new Execute", () => {
    const env = makeEnvironment();
    const verdict = admitEnvironmentOperation(env, "EXECUTE", makeExecution({ status: "AMBIGUOUS" }));
    expect(verdict).toMatchObject({ admitted: false, outcome: "ambiguous" });
  });
});

// ---------------------------------------------------------------------------
// Typed safe rejection (FAILURE_MATRIX): invalid record/envelope input is a
// typed schema rejection, and denial outcome classes stay distinct.
// ---------------------------------------------------------------------------

describe("ENV001 typed safe rejection", () => {
  it("invalid records/envelopes fail schema validation", () => {
    expect(EnvironmentSchema.safeParse({}).success).toBe(false);
    expect(RuntimeOwnerSchema.safeParse({}).success).toBe(false);
    expect(EnvironmentCommandEnvelopeSchema.safeParse({ envelope: "environment-command" }).success).toBe(false);
    expect(EnvironmentResultEnvelopeSchema.safeParse({ envelope: "environment-result" }).success).toBe(false);
  });
});
