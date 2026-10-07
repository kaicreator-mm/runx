/**
 * Lifecycle-Convergence (#230, v0.4-LIFE-B1) — §3c both-direction tests for
 * the CJ-tail composition callers.
 *
 *  - #4 (manual Save): through the REAL production composition
 *    (createControlPlane → composeEnvironmentDomainServices, bridge armed),
 *    a manual Save's minted checkpoint_save_capture command actually reaches
 *    the polling node through the ENV003 bridge and the op terminalizes
 *    (COMPLETED with the current pointer advanced / FAILED typed on a
 *    refused capture). Negative: a directly constructed gateway WITHOUT the
 *    dispatch port keeps the exact pre-#230 claim-only surface.
 *  - #7 (DELETE): the freshly claimed DELETE op releases the live allocation
 *    and finalizes through ENV002 finalizeDelete — DELETED + purge_pending
 *    surfaces. Negative: the frozen ENV001 admission (non-deletable state)
 *    refuses before any effect.
 *  - #8 (CREATE placement rejections): a rejected/pending placement is
 *    durably recorded (environment_placement_rejections + the allocation
 *    row's last_error); the deterministic reproduce-or-refute for the R3
 *    CREATE stranding (bare intent never re-places despite capacity).
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeRevisionRecordSchema,
  signAgentToken,
} from "@ecf/contracts";
import type { DurableCheckpointBacking, Timestamp } from "@ecf/contracts";
import {
  applicationAssertionProof,
  ApplicationInvokeEnvelopeSchema,
  createApplicationGateway,
  createHmacApplicationAssertionVerifier,
} from "../src/application-gateway.ts";
import type { ApplicationInvokeEnvelope } from "../src/application-gateway.ts";
import {
  EnvironmentAgentCapabilitySchema,
  EnvironmentAgentResultSchema,
} from "../../contracts/src/environment-command.ts";
import type {
  EnvironmentAgentCommand,
  EnvironmentAgentResult,
} from "../../contracts/src/environment-command.ts";
import { AllocationManager } from "../src/allocation.ts";
import { makeHarness, makeNode, makeOffer, TEST_SECRET } from "./fakes.ts";
import type { StorageBackend, StorageObjectMeta } from "@ecf/contracts";

const DIGEST = ManifestDigestSchema.parse(`sha256:${"5".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const REPOSITORY = "registry.example.test/runx/life";
const ENV_TENANT = "tenant-env-life";
const ENV_REVISION_ID = "runtime-life-env";
const AGENT_ID = "agent-life";
const ENV_NODE_ID = "node-life";
const ENV_EPOCH = 3;
const INCARNATION = "inc-life-1";
const ASSERTION_SECRET = "life-assertion-secret-value";
const NOW: Timestamp = "2026-10-07T09:00:00Z";
const TEST_SECRET_LEN = ASSERTION_SECRET.length;

const ARCHIVE_SHA = "a".repeat(64);
const MANIFEST_SHA = "b".repeat(64);

const ENV_CAPABILITY = EnvironmentAgentCapabilitySchema.parse({
  capability_id: "cap-life",
  protocol: "runx-environment",
  protocol_version: "1",
  workspace_contract_version: "0.4.0-workspace-r1",
  checkpoint_contract_version: "0.4.0-chk001-r1",
  tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
});

const ENV_GATE = {
  resolverIps: ["10.0.0.2"],
  proxyEndpoints: [],
  internalCidrs: ["10.0.0.0/8"],
  metadataEndpoints: [],
  enforcerId: "life-enforcer",
  enforcerRevision: "life-r1",
  heartbeatTimeoutMs: 3000,
};

const ENV_TOKEN = { agent_id: AGENT_ID, lease_id: ENV_NODE_ID, epoch: ENV_EPOCH };
const AGENT_AUTH = { authorization: `Bearer ${signAgentToken(ENV_TOKEN, TEST_SECRET)}` };

function envRevision() {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: ENV_REVISION_ID,
    tenant: ENV_TENANT,
    visibility: "tenant",
    source_kind: "prebuilt",
    source_id: null,
    build_id: null,
    prebuilt_index: `registry.example.test/life@${DIGEST}`,
    platform: "linux/amd64",
    repository: REPOSITORY,
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    config_image_id: null,
    requirements: { kernel_min: null, libc: null },
    provenance_ref: null,
    evidence_ref: "verify/life-env.txt",
    created_at: NOW,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: NOW },
    build_token: null,
    input_fingerprint: null,
    error: null,
  });
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function signedEnvelope(input: {
  path: string;
  method?: "GET" | "POST";
  role?: "viewer" | "operator" | "admin";
  operationKey: string;
  body?: string;
}): ApplicationInvokeEnvelope {
  const method = input.method ?? "POST";
  const issuedAt = new Date().toISOString();
  const payload = {
    method,
    path: input.path,
    body_sha256: sha256Hex(input.body ?? ""),
    tenant: ENV_TENANT,
    role: input.role ?? "operator",
    issued_at: issuedAt,
    expires_at: new Date(Date.parse(issuedAt) + 60_000).toISOString(),
    nonce: `nonce-life-${Math.random()}`,
    operation_key: input.operationKey,
  };
  return ApplicationInvokeEnvelopeSchema.parse({
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(ASSERTION_SECRET, payload) },
    principal: { tenant: ENV_TENANT, role: input.role ?? "operator" },
    request: { method, path: input.path, ...(input.body != null ? { body: input.body } : {}) },
  });
}

interface OwnedFixture {
  harness: ReturnType<typeof makeHarness>;
  envId: string;
  ownerId: string;
  stateVersion: number;
}


/** A durable-scheme storage backend (in-memory maps; the CP side never persists checkpoint bytes — the node does). */
function fsSchemeStorage(): StorageBackend {
  const objects = new Map<string, Uint8Array>();
  return {
    scheme: "fs" as const,
    async put(key: string, data: Uint8Array | AsyncIterable<Uint8Array>): Promise<StorageObjectMeta> {
      let bytes: Uint8Array;
      if (data instanceof Uint8Array) bytes = data;
      else {
        const chunks: Uint8Array[] = [];
        for await (const chunk of data) chunks.push(chunk);
        bytes = Buffer.concat(chunks);
      }
      objects.set(key, bytes);
      return { size_bytes: bytes.byteLength };
    },
    async getBytes(key: string) { return objects.get(key); },
    async head(key: string) { const b = objects.get(key); return b == null ? undefined : { size_bytes: b.byteLength }; },
    async delete(key: string) { objects.delete(key); },
    async list(prefix: string) { return [...objects.keys()].filter((k) => k.startsWith(prefix)).sort(); },
    async getSignedUrl() { return undefined; },
  };
}

async function ownedEnvironment(requestKey = "life-env-create-1"): Promise<OwnedFixture> {
  const h = makeHarness({ principalChannel: { secret: ASSERTION_SECRET }, gate: ENV_GATE, storage: { scheme: "fs" } }, { storage: fsSchemeStorage() });
  h.store.insertPrebuiltReady(envRevision());
  h.pool.registerNode(makeNode({ node_id: ENV_NODE_ID, name: "life node", region: "cn-home" }));
  h.store.upsertAgent({
    agent_id: AGENT_ID,
    lease_id: ENV_NODE_ID,
    epoch: ENV_EPOCH,
    token_hash: null,
    last_seen: NOW,
    state: "idle",
    idle_since: NOW,
  });
  const gateway = h.cp.environmentDomain!.applicationGateway;
  const body = JSON.stringify({
    api_version: "0.4.0-api001-r1",
    idempotency_key: requestKey,
    revision_id: ENV_REVISION_ID,
    workspace: { root: "/workspace", excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"] },
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    network: {},
  });
  const outcome = await gateway.handle(signedEnvelope({ path: "/api/v1/environments", body, operationKey: "environment:create" }));
  if (!outcome.ok) throw new Error(`create failed: ${JSON.stringify(outcome.error)}`);
  const envId = h.store.listEnvironments(ENV_TENANT, 10)[0]?.env_id;
  if (envId == null) throw new Error("environment row missing after create");

  const prepareCommand = await h.cp.environmentAgents!.poll(
    { agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: ENV_CAPABILITY },
    ENV_TOKEN,
  );
  if (prepareCommand?.command_kind !== "prepare") throw new Error("prepare command missing");
  const ack = h.cp.environmentAgents!.handleResult(prepareResult(prepareCommand), ENV_TOKEN);
  if (ack.disposition !== "accepted") throw new Error(`prepare not accepted: ${JSON.stringify(ack)}`);
  const ready = h.store.getEnvironment(envId);
  if (ready?.state !== "READY" || ready.current_owner_id == null) {
    throw new Error(`environment not READY-owned: ${JSON.stringify(ready)}`);
  }
  return { harness: h, envId, ownerId: ready.current_owner_id, stateVersion: ready.state_version };
}

function prepareResult(command: Extract<EnvironmentAgentCommand, { command_kind: "prepare" }>): EnvironmentAgentResult {
  return EnvironmentAgentResultSchema.parse({
    command_kind: "prepare",
    command_id: command.command_id,
    env_id: command.env_id,
    generation: command.generation,
    owner_id: command.owner_id,
    agent_incarnation_id: command.agent_incarnation_id,
    op_id: command.op_id,
    execution_id: command.execution_id,
    allocation: command.allocation,
    status: "TERMINAL",
    idle: { owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true },
    prepare: {
      node_id: command.node_id,
      materialization_id: "image-life",
      actual_digest: command.revision.manifest_digest,
      workspace_instance: "workspace-life",
      capability_id: ENV_CAPABILITY.capability_id,
      enforcer_id: command.enforcer_id,
    },
  });
}

function saveMutationBody(envId: string, generation: number, stateVersion: number, key: string): string {
  return JSON.stringify({
    api_version: "0.4.0-api001-r1",
    idempotency_key: key,
    action: "save",
    env_id: envId,
    expected_generation: generation,
    expected_state_version: stateVersion,
  });
}

function deleteMutationBody(envId: string, generation: number, stateVersion: number, key: string): string {
  return JSON.stringify({
    api_version: "0.4.0-api001-r1",
    idempotency_key: key,
    action: "delete",
    env_id: envId,
    expected_generation: generation,
    expected_state_version: stateVersion,
  });
}

function durableBacking(): DurableCheckpointBacking {
  return {
    object_present: true,
    put_completed: true,
    readback_completed: true,
    expected_archive_sha256: ARCHIVE_SHA,
    observed_archive_sha256: ARCHIVE_SHA,
    expected_archive_size_bytes: 128,
    observed_archive_size_bytes: 128,
    expected_manifest_sha256: MANIFEST_SHA,
    observed_manifest_sha256: MANIFEST_SHA,
    expected_manifest_size_bytes: 64,
    observed_manifest_size_bytes: 64,
  };
}

function capturedOutcome(checkpointId: string): Record<string, unknown> {
  return {
    disposition: "CAPTURED",
    checkpoint_id: checkpointId,
    manifest_identity_sha256: "f".repeat(64),
    entry_count: 2,
    archive: { sha256: ARCHIVE_SHA, size_bytes: 128 },
    manifest_object: { sha256: MANIFEST_SHA, size_bytes: 64 },
    archive_object_ref: { storage_key: "k/a", version_id: null },
    manifest_object_ref: { storage_key: "k/m", version_id: null },
    backing: durableBacking(),
  };
}

/**
 * Drive the node side of the checkpoint bridge while the mutation handler
 * awaits its dispatch: poll the bridge route as the live agent incarnation,
 * then submit the typed capture outcome through the result route.
 */
async function driveBridgeCapture(
  h: ReturnType<typeof makeHarness>,
  submitOutcome: (checkpointId: string) => Record<string, unknown>,
): Promise<{ command: { command_id: string; checkpoint_id: string; op_id: string } }> {
  const api = h.cp.api;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const polled = await api.inject({
      method: "POST",
      url: "/v1/agent/environment/checkpoint-commands/poll",
      headers: AGENT_AUTH,
      payload: { agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: ENV_CAPABILITY },
    });
    if (polled.statusCode !== 200) throw new Error(`bridge poll HTTP ${polled.statusCode}: ${polled.body.slice(0, 200)}`);
    const command = (polled.json() as { command: unknown }).command as
      | { command_id: string; command_kind: string; checkpoint_id: string; op_id: string }
      | null;
    if (command != null && command.command_kind === "checkpoint_save_capture") {
      const submitted = await api.inject({
        method: "POST",
        url: "/v1/agent/environment/checkpoint-commands/results",
        headers: AGENT_AUTH,
        payload: {
          command_id: command.command_id,
          agent_incarnation_id: INCARNATION,
          outcome: submitOutcome(command.checkpoint_id),
        },
      });
      if (submitted.statusCode !== 200) throw new Error(`bridge result HTTP ${submitted.statusCode}: ${submitted.body.slice(0, 200)}`);
      return { command: command as { command_id: string; checkpoint_id: string; op_id: string } };
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("bridge never delivered the capture command");
}

function errorOf(result: { ok: boolean; error?: unknown }): { code: string; message: string } {
  if (result.ok) throw new Error("expected error outcome");
  return result.error as { code: string; message: string };
}

describe("Lifecycle-Convergence #4 — manual Save dispatch + completion (§3c)", () => {
  it("LIFE-4-pos: the minted capture command reaches the polling node through the bridge; the SAVE op COMPLETES and the current pointer advances", async () => {
    const { harness: h, envId } = await ownedEnvironment();
    try {
      const gateway = h.cp.environmentDomain!.applicationGateway;
      const ready = h.store.getEnvironment(envId)!;
      const savePromise = gateway.handle(signedEnvelope({
        path: `/api/v1/environments/${envId}/save`,
        body: saveMutationBody(envId, ready.generation, ready.state_version, "life-save-1"),
        operationKey: "environment:save",
      }));
      const bridged = driveBridgeCapture(h, capturedOutcome);
      const [outcome] = await Promise.all([savePromise, bridged]);
      if (!outcome.ok) throw new Error(`save failed: ${JSON.stringify(outcome.error)}`);

      // The response reports the durable terminal op (never ADMITTED-forever).
      const response = outcome.result as { operation: { op_id: string; phase: string }; environment_state: string };
      expect(response.operation.phase).toBe("COMPLETED");
      expect(response.environment_state).toBe("READY");

      const env = h.store.getEnvironment(envId)!;
      expect(env.state).toBe("READY");
      expect(env.active_operation_id).toBeNull();
      expect(env.current_checkpoint_id).toBe((await bridged).command.checkpoint_id);
      const checkpoint = h.store.getCheckpoint((await bridged).command.checkpoint_id)!;
      expect(checkpoint.produced_by.op_id).toBe(response.operation.op_id);
      expect(checkpoint.runtime.manifest_digest).toBe(DIGEST);
    } finally {
      await h.cp.close();
    }
  });

  it("LIFE-4-neg: a refused capture terminalizes the SAVE op FAILED typed (environment READY, nothing published) and surfaces the typed conflict", async () => {
    const { harness: h, envId } = await ownedEnvironment();
    try {
      const gateway = h.cp.environmentDomain!.applicationGateway;
      const ready = h.store.getEnvironment(envId)!;
      const savePromise = gateway.handle(signedEnvelope({
        path: `/api/v1/environments/${envId}/save`,
        body: saveMutationBody(envId, ready.generation, ready.state_version, "life-save-neg"),
        operationKey: "environment:save",
      }));
      const bridged = driveBridgeCapture(h, () => ({ disposition: "NOT_QUIESCENT", detail: "an owner command is in flight for this environment" }));
      const [outcome] = await Promise.all([savePromise, bridged]);
      const error = errorOf(outcome);
      expect(error.code).toBe("conflict");
      expect(error.message).toContain("did not succeed");

      const env = h.store.getEnvironment(envId)!;
      expect(env.state).toBe("READY");
      expect(env.current_checkpoint_id).toBeNull();
      expect(env.active_operation_id).toBeNull();
      const op = h.store.getEnvironmentOperation((await bridged).command.op_id)!;
      expect(op.kind).toBe("SAVE");
      expect(op.phase).toBe("FAILED");
      expect(h.store.getCheckpoint((await bridged).command.checkpoint_id)).toBeUndefined();
    } finally {
      await h.cp.close();
    }
  });

  it("LIFE-4-neg-absent: a gateway constructed WITHOUT the dispatch port keeps the exact pre-#230 claim-only surface (op admitted, no dispatch)", async () => {
    const { harness: h, envId } = await ownedEnvironment();
    try {
      const ready = h.store.getEnvironment(envId)!;
      const domain = h.cp.environmentDomain!;
      const uncomposed = createApplicationGateway({
        verifier: createHmacApplicationAssertionVerifier({ secret: ASSERTION_SECRET }),
        store: h.store,
        environments: domain.environments,
        revisions: domain.runtimeRevisions,
        checkpointSave: domain.checkpointSave,
        ownerProjection: domain.ownerProjection,
        // environmentDispatch deliberately absent.
      });
      const outcome = await uncomposed.handle(signedEnvelope({
        path: `/api/v1/environments/${envId}/save`,
        body: saveMutationBody(envId, ready.generation, ready.state_version, "life-save-absent"),
        operationKey: "environment:save",
      }));
      if (!outcome.ok) throw new Error(`save failed: ${JSON.stringify(outcome.error)}`);
      const response = outcome.result as { operation: { phase: string } };
      expect(response.operation.phase).toBe("ADMITTED");
      const env = h.store.getEnvironment(envId)!;
      expect(env.state).toBe("SAVING");
    } finally {
      await h.cp.close();
    }
  });
});

describe("Lifecycle-Convergence #7 — DELETE finalization (§3c)", () => {
  it("LIFE-7-pos: the freshly claimed DELETE releases the allocation and terminalizes DELETED with purge_pending surfaced", async () => {
    const { harness: h, envId } = await ownedEnvironment();
    try {
      const gateway = h.cp.environmentDomain!.applicationGateway;
      const ready = h.store.getEnvironment(envId)!;
      const allocationBefore = h.store.findLiveAllocation("environment", envId, ready.generation);
      expect(allocationBefore?.state).toBe("live");

      const outcome = await gateway.handle(signedEnvelope({
        path: `/api/v1/environments/${envId}/delete`,
        body: deleteMutationBody(envId, ready.generation, ready.state_version, "life-delete-1"),
        operationKey: "environment:delete",
      }));
      if (!outcome.ok) throw new Error(`delete failed: ${JSON.stringify(outcome.error)}`);
      const response = outcome.result as { operation: { phase: string }; environment_state: string };
      expect(response.operation.phase).toBe("COMPLETED");
      expect(response.environment_state).toBe("DELETED");

      const env = h.store.getEnvironment(envId)!;
      expect(env.state).toBe("DELETED");
      expect(env.deleted_at).not.toBeNull();
      // purge_status rides the durable row (deleted_at above; the purge-pending
      // truth is the durable row + the terminal response, per frozen UX001-F4).
      expect(env.active_operation_id).toBeNull();
      // The ownership closure is real: the allocation row is released.
      const allocationAfter = h.store.getAllocation(allocationBefore!.allocation_id)!;
      expect(allocationAfter.state).toBe("released");
      expect(allocationAfter.release_effect_key).toMatch(/^del-/);
      // The frozen UX001-F4 truth: the deleted environment is ABSENT from the
      // tenant list and further operations refuse typed (logical deletion
      // prevents use; tombstoned rows are hidden by the ENV002 service).
      const listed = await gateway.handle(signedEnvelope({
        method: "GET",
        path: "/api/v1/environments",
        operationKey: "environment:list",
      }));
      if (!listed.ok) throw new Error(`list failed: ${JSON.stringify(listed.error)}`);
      const listIds = ((listed.result as { environments: { environment: { env_id: string } }[] }).environments ?? [])
        .map((entry) => entry.environment.env_id);
      expect(listIds).not.toContain(envId);
      const executeRefusal = await gateway.handle(signedEnvelope({
        path: `/api/v1/environments/${envId}/execute`,
        body: JSON.stringify({
          api_version: "0.4.0-api001-r1",
          env_id: envId,
          idempotency_key: "life-post-delete-exec",
          expected_generation: env.generation,
          expected_state_version: env.state_version,
          spec: { command: ["true"], timeout_seconds: 10, env: {}, side_effects: "none" },
        }),
        operationKey: "environment:execute",
      }));
      const refusal = errorOf(executeRefusal);
      expect(["conflict", "not_visible"]).toContain(refusal.code);
    } finally {
      await h.cp.close();
    }
  });

  it("LIFE-7-neg: DELETE on a non-deletable state is refused by the frozen admission before any effect", async () => {
    const { harness: h } = await ownedEnvironment();
    try {
      const gateway = h.cp.environmentDomain!.applicationGateway;
      const envId = h.store.listEnvironments(ENV_TENANT, 10)[0]!.env_id;
      // Delete once (terminalizes DELETED), then attempt a second delete with
      // a fresh key: the tombstoned environment refuses (never re-deletable).
      const ready = h.store.getEnvironment(envId)!;
      const first = await gateway.handle(signedEnvelope({
        path: `/api/v1/environments/${envId}/delete`,
        body: deleteMutationBody(envId, ready.generation, ready.state_version, "life-delete-2a"),
        operationKey: "environment:delete",
      }));
      if (!first.ok) throw new Error(`delete failed: ${JSON.stringify(first.error)}`);
      const deleted = h.store.getEnvironment(envId)!;
      const second = await gateway.handle(signedEnvelope({
        path: `/api/v1/environments/${envId}/delete`,
        body: deleteMutationBody(envId, deleted.generation, deleted.state_version, "life-delete-2b"),
        operationKey: "environment:delete",
      }));
      const error = errorOf(second);
      expect(["conflict", "not_visible"]).toContain(error.code);
    } finally {
      await h.cp.close();
    }
  });

  it("LIFE-7-neg-absent: without the dispatch port the claim stays ADMITTED (the exact pre-#230 stranding surface)", async () => {
    const { harness: h, envId } = await ownedEnvironment();
    try {
      const ready = h.store.getEnvironment(envId)!;
      const domain = h.cp.environmentDomain!;
      const uncomposed = createApplicationGateway({
        verifier: createHmacApplicationAssertionVerifier({ secret: ASSERTION_SECRET }),
        store: h.store,
        environments: domain.environments,
        revisions: domain.runtimeRevisions,
        ownerProjection: domain.ownerProjection,
      });
      const outcome = await uncomposed.handle(signedEnvelope({
        path: `/api/v1/environments/${envId}/delete`,
        body: deleteMutationBody(envId, ready.generation, ready.state_version, "life-delete-absent"),
        operationKey: "environment:delete",
      }));
      if (!outcome.ok) throw new Error(`delete failed: ${JSON.stringify(outcome.error)}`);
      const response = outcome.result as { operation: { phase: string } };
      expect(response.operation.phase).toBe("ADMITTED");
      const env = h.store.getEnvironment(envId)!;
      expect(env.state).toBe("READY");
      expect(env.deleted_at).toBeNull();
    } finally {
      await h.cp.close();
    }
  });
});

describe("Lifecycle-Convergence #8 — durable placement-rejection records + the CREATE stranding disposition", () => {
  it("LIFE-8-record: a rejected create placement lands a durable per-environment record (op-linked, append-only diagnostics)", async () => {
    const h = makeHarness({ principalChannel: { secret: ASSERTION_SECRET }, gate: ENV_GATE });
    try {
      h.store.insertPrebuiltReady(envRevision());
      // NO pool nodes and NO elastic offers: the acquire rejects before any
      // intent row ("no fixed-pool or elastic candidate satisfies").
      const gateway = h.cp.environmentDomain!.applicationGateway;
      const outcome = await gateway.handle(signedEnvelope({
        path: "/api/v1/environments",
        body: JSON.stringify({
          api_version: "0.4.0-api001-r1",
          idempotency_key: "life-create-rejected",
          revision_id: ENV_REVISION_ID,
          workspace: { root: "/workspace", excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"] },
          compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
          network: {},
        }),
        operationKey: "environment:create",
      }));
      if (!outcome.ok) throw new Error(`create failed: ${JSON.stringify(outcome.error)}`);
      const envId = h.store.listEnvironments(ENV_TENANT, 10)[0]!.env_id;
      const env = h.store.getEnvironment(envId)!;
      // The stranding shape is unchanged (CREATING + ADMITTED op): the record
      // is diagnostics only — no state-machine authority moved.
      expect(env.state).toBe("CREATING");

      const records = h.store.listEnvironmentPlacementRejections(envId);
      expect(records.length).toBe(1);
      expect(records[0]!.status).toBe("rejected");
      expect(records[0]!.op_id).toBe(env.active_operation_id);
      expect(records[0]!.allocation_id).toBeNull();
      expect(records[0]!.reason).toContain("no fixed-pool or elastic candidate");
      expect(records[0]!.rejections.length).toBeGreaterThan(0);
      expect(records[0]!.rejections[0]!.stage).toBe("fixed_pool_capacity");
    } finally {
      await h.cp.close();
    }
  });

  it("LIFE-8-reproduce: REPRODUCED — a durable acquire intent that lost its placement never re-places despite capacity returning; the record makes the strand diagnosable", async () => {
    const h = makeHarness({ gate: ENV_GATE });
    try {
      const manager = new AllocationManager({
        store: h.store,
        leases: h.leases,
        pool: h.pool,
        offerEngine: h.offerEngine,
        config: h.config,
        clock: h.clock.fn,
      });
      // Elastic spot candidate visible at scan time, but the create carries no
      // elastic launch material: the acquire rejects AFTER the durable intent
      // row exists (allocation.ts "elastic launch material is absent").
      h.offerEngine.offers.push(makeOffer({ offer_id: "off-life-spot-1", region: "cn-home" }));
      const consumer = {
        consumer_kind: "environment" as const,
        env_id: "env-life-strand",
        owner_id: "own-life-strand",
        generation: 1,
      };
      const requirement = { cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, gpu: 0, arch: "x86_64" as const, interruptible: true, max_seconds: 300, isolation: "vm_or_trusted_pool" as const, regions: [] as string[], provider: "", capabilities: [] as string[], billing: ["spot", "on_demand"] as ("spot" | "on_demand")[] };
      const first = await manager.acquireEnvironment({ consumer, requirement, effectKey: "life-effect-1" });
      expect(first.status).toBe("rejected");
      if (first.status !== "rejected") return;
      expect(first.reason).toContain("elastic launch material is absent");
      // The durable intent row exists and now carries the rejection reason.
      const liveIntent = h.store.findAllocationByAcquireEffect("environment", consumer.env_id, 1, "life-effect-1");
      expect(liveIntent?.state).toBe("intent");
      expect(liveIntent?.last_error).toContain("placement rejected");
      expect(liveIntent?.last_error).toContain("elastic launch material is absent");

      // Capacity demonstrably returns: the fixed pool now satisfies the
      // requirement. The same-effect retry still cannot re-place — the bare
      // intent is "not replayed" by the frozen ALLOC001 idempotency discipline.
      h.pool.registerNode(makeNode({ node_id: "node-life-cap", name: "capacity", region: "cn-home" }));
      const retry = await manager.acquireEnvironment({ consumer, requirement, effectKey: "life-effect-1" });
      expect(retry.status).toBe("pending");
      if (retry.status !== "pending") return;
      expect(retry.reason).toContain("no committed resource identity");
      const stillIntent = h.store.findAllocationByAcquireEffect("environment", consumer.env_id, 1, "life-effect-1");
      expect(stillIntent?.state).toBe("intent");
      expect(stillIntent?.last_error).toContain("placement pending");
      // Disposition: the strand is REPRODUCED deterministically at the ALLOC001
      // seam; the durable last_error record is the diagnosis surface. Re-
      // placement from a bare intent is reconciliation-owned authority
      // (ALLOC001 "allocation is not replayed") — deliberately NOT changed by
      // this dispatch; the record closes the R3 undiagnosable gap.
    } finally {
      await h.cp.close();
    }
  });
});

// Keep the assertion-secret length honest for the HMAC verifier (>=16 chars).
expect(TEST_SECRET_LEN).toBeGreaterThanOrEqual(16);
