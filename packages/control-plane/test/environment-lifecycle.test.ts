import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
  sha256Hex,
} from "@ecf/contracts";
import type {
  RuntimeRevisionRecord,
  Timestamp,
} from "@ecf/contracts";
import type {
  AllocationManager,
  EnvironmentAcquireInput,
  EnvironmentAcquireResult,
} from "../src/allocation.ts";
import {
  EnvironmentService,
  EnvironmentServiceError,
} from "../src/environments.ts";
import type {
  EnvironmentCreateResult,
  EnvironmentOperationClaimResult,
} from "../src/environments.ts";
import type {
  RuntimeRevisionService,
  TrustedRuntimePrincipal,
} from "../src/runtime-revisions.ts";
import {
  SqliteStore,
} from "../src/store/sqlite.ts";
import type {
  EnvironmentFence,
  EnvironmentReadyFacts,
} from "../src/store/sqlite.ts";
import { makeSpec } from "./fakes.ts";

const TENANT = "tenant-a";
const OTHER_TENANT = "tenant-b";
const REVISION_ID = "runtime-ready-a";
const NOW: Timestamp = "2026-10-03T07:00:00Z";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"a".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse(
  "application/vnd.oci.image.manifest.v1+json",
);

function principal(
  tenant = TENANT,
  isAdmin = false,
): TrustedRuntimePrincipal {
  return { tenant, isAdmin };
}

function readyRevision(
  tenant = TENANT,
  revisionId = REVISION_ID,
): RuntimeRevisionRecord {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: revisionId,
    tenant,
    visibility: "tenant",
    source_kind: "prebuilt",
    source_id: null,
    build_id: null,
    prebuilt_index: `registry.example.test/${tenant}/${revisionId}@${DIGEST}`,
    platform: "linux/amd64",
    repository: `registry.example.test/${tenant}/${revisionId}`,
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    config_image_id: null,
    requirements: { kernel_min: null, libc: null },
    provenance_ref: null,
    evidence_ref: "verify/env002-ready.json",
    created_at: NOW,
    state: "READY",
    publication: {
      complete: true,
      platform_verified: true,
      verified_at: NOW,
    },
    build_token: null,
    input_fingerprint: null,
    error: null,
  });
}

function runtimePort(store: SqliteStore): RuntimeRevisionService {
  return {
    getRevision(
      trusted: TrustedRuntimePrincipal,
      revisionId: string,
    ): RuntimeRevisionRecord | undefined {
      const revision = store.getRevision(revisionId);
      if (revision == null) return undefined;
      if (!trusted.isAdmin && revision.tenant !== trusted.tenant) return undefined;
      return revision;
    },
  } as unknown as RuntimeRevisionService;
}

class FakeAllocator {
  calls = 0;
  sawDurableClaimBeforeEffect = false;
  sawConsumerReferenceBeforeEffect = false;

  // erasableSyntaxOnly forbids parameter properties; declare the field explicitly.
  private readonly store: SqliteStore;

  constructor(store: SqliteStore) {
    this.store = store;
  }

  async acquireEnvironment(
    input: EnvironmentAcquireInput,
  ): Promise<EnvironmentAcquireResult> {
    this.calls += 1;
    const environment = this.store.getEnvironment(input.consumer.env_id);
    this.sawDurableClaimBeforeEffect =
      environment != null &&
      environment.active_operation_id != null &&
      this.store.getEnvironmentOperation(environment.active_operation_id) != null;
    this.sawConsumerReferenceBeforeEffect =
      environment != null &&
      this.store
        .listConsumerReferences(environment.tenant, environment.revision_id)
        .some(
          (fact) =>
            fact.reference.consumer_kind === "environment" &&
            fact.reference.consumer_id === environment.env_id,
        );

    const allocationId = `alloc-${sha256Hex(
      `${input.consumer.env_id}:${input.consumer.generation}:${input.effectKey}`,
    ).slice(0, 24)}`;
    let allocation = this.store.claimAllocationIntent({
      allocation_id: allocationId,
      consumer_kind: "environment",
      consumer_id: input.consumer.env_id,
      generation: input.consumer.generation,
      owner_id: input.consumer.owner_id,
      acquire_effect_key: input.effectKey,
      input_hash: sha256Hex(JSON.stringify({
        consumer: input.consumer,
        requirement: input.requirement,
        effectKey: input.effectKey,
      })),
      resource_kind: null,
      node_id: null,
      cpu: null,
      memory_gib: null,
      lease_id: null,
      lease_epoch: null,
      state: "intent",
      release_effect_key: null,
      release_outcome: null,
      last_error: null,
      created_at: NOW,
      updated_at: NOW,
    });
    const live = this.store.updateAllocation(
      allocation.allocation_id,
      {
        resource_kind: "fixed_pool",
        node_id: "node-env002",
        cpu: input.requirement.cpu,
        memory_gib: input.requirement.memory_gib,
        state: "live",
        last_error: null,
      },
      NOW,
    );
    if (live == null) throw new Error("fake allocation disappeared");
    allocation = live;
    return {
      status: "allocated",
      allocation,
      placement: {
        fallback_chain: ["fixed_pool_capacity"],
        rejections: [],
        candidates_considered: 1,
        catalog_fetched_at: NOW,
        selected: {
          kind: "fixed_pool",
          stage: "fixed_pool_capacity",
          node_id: "node-env002",
        },
      },
    };
  }
}

interface Fixture {
  store: SqliteStore;
  allocator: FakeAllocator;
  service: EnvironmentService;
}

function fixture(
  revision = readyRevision(),
  options: { store?: SqliteStore; now?: () => Timestamp } = {},
): Fixture {
  const store = options.store ?? new SqliteStore(":memory:");
  store.insertPrebuiltReady(revision);
  const allocator = new FakeAllocator(store);
  const service = new EnvironmentService({
    store,
    revisions: runtimePort(store),
    allocations: allocator as unknown as AllocationManager,
    now: options.now ?? (() => NOW),
  });
  return { store, allocator, service };
}

const SPEC = makeSpec();
const WORKSPACE = {
  root: "/workspace",
  contract_version: "1",
};

async function createAllocated(
  f: Fixture,
  requestKey = "create-request-1",
): Promise<EnvironmentCreateResult> {
  const result = await f.service.create(
    principal(),
    REVISION_ID,
    WORKSPACE,
    SPEC.compute,
    SPEC.network,
    requestKey,
  );
  expect(result.kind).toBe("created");
  expect(result.operationToken).not.toBeNull();
  expect(result.allocation?.status).toBe("allocated");
  return result;
}

function createFence(
  created: EnvironmentCreateResult,
): EnvironmentFence {
  if (created.operationToken == null) {
    throw new Error("created Environment must carry its writer token");
  }
  return {
    envId: created.environment.env_id,
    opId: created.operation.op_id,
    operationToken: created.operationToken,
    generation: created.environment.generation,
    ownerId: null,
    stateVersion: created.environment.state_version,
  };
}

function readyFacts(
  created: EnvironmentCreateResult,
): EnvironmentReadyFacts {
  if (created.allocation?.status !== "allocated") {
    throw new Error("test fixture requires an allocated Environment");
  }
  const allocation = created.allocation.allocation;
  const owner = RuntimeOwnerSchema.parse({
    owner_id: created.ownerId,
    env_id: created.environment.env_id,
    generation: created.environment.generation,
    allocation: {
      kind: "fixed_pool",
      allocation_id: allocation.allocation_id,
    },
    node_id: allocation.node_id ?? "node-env002",
    agent_incarnation_id: "agent-incarnation-1",
    materialization_id: "materialization-1",
    actual_digest: DIGEST,
    workspace_instance: "workspace-instance-1",
    capability_id: "capability-1",
    enforcer_id: "enforcer-1",
    ended_at: null,
  });
  return {
    owner,
    revisionId: REVISION_ID,
    actualDigest: DIGEST,
    rootMaterialized: true,
    enforcerReady: true,
  };
}

async function createReady(
  f: Fixture,
): Promise<{
  created: EnvironmentCreateResult;
  facts: EnvironmentReadyFacts;
  ready: ReturnType<EnvironmentService["commitReady"]>;
}> {
  const created = await createAllocated(f);
  const facts = readyFacts(created);
  const ready = f.service.commitReady(
    principal(),
    createFence(created),
    facts,
  );
  return { created, facts, ready };
}

describe("ENV002 EnvironmentService", () => {
  it("ENV002-P1 ENV002-P3 ENV002-DC-M1 ENV002-DC-M3: durable claim/ref precede allocation and CREATE replay never replays the effect", async () => {
    const f = fixture();
    try {
      const jobsBefore = f.store.listJobs().length;
      const first = await createAllocated(f);
      expect(f.allocator.calls).toBe(1);
      expect(f.allocator.sawDurableClaimBeforeEffect).toBe(true);
      expect(f.allocator.sawConsumerReferenceBeforeEffect).toBe(true);
      expect(first.operation.effect_ids).toEqual([first.effectId]);
      expect(f.store.listJobs()).toHaveLength(jobsBefore);

      const replay = await f.service.create(
        principal(),
        REVISION_ID,
        WORKSPACE,
        SPEC.compute,
        SPEC.network,
        "create-request-1",
      );
      expect(replay.kind).toBe("replay");
      expect(replay.environment.env_id).toBe(first.environment.env_id);
      expect(replay.operation.op_id).toBe(first.operation.op_id);
      expect(replay.operationToken).toBeNull();
      expect(replay.allocation).toBeNull();
      expect(f.allocator.calls).toBe(1);

      const beforeReconstruct = f.allocator.calls;
      const reconstructed =
        f.service.reconstructNonTerminalOperations(principal());
      expect(reconstructed.some(
        (op) => op.op_id === first.operation.op_id,
      )).toBe(true);
      expect(
        (reconstructed[0] as typeof reconstructed[number] & {
          requires_verification?: boolean;
        }).requires_verification,
      ).toBe(true);
      expect(f.allocator.calls).toBe(beforeReconstruct);
    } finally {
      f.store.close();
    }
  });

  it("ENV002-N7: absent, cross-tenant and non-READY revisions reject before durable Environment or allocation effect", async () => {
    const f = fixture();
    try {
      await expect(
        f.service.create(
          principal(),
          "missing-revision",
          WORKSPACE,
          SPEC.compute,
          SPEC.network,
          "missing",
        ),
      ).rejects.toMatchObject({
        code: "not_visible",
      });
      expect(f.allocator.calls).toBe(0);
      expect(f.store.listEnvironments(TENANT, 100)).toHaveLength(0);
    } finally {
      f.store.close();
    }

    const cross = fixture(
      readyRevision(OTHER_TENANT, "runtime-other"),
    );
    try {
      await expect(
        cross.service.create(
          principal(),
          "runtime-other",
          WORKSPACE,
          SPEC.compute,
          SPEC.network,
          "cross",
        ),
      ).rejects.toMatchObject({
        code: "not_visible",
      });
      expect(cross.allocator.calls).toBe(0);
      expect(cross.store.listEnvironments(TENANT, 100)).toHaveLength(0);
    } finally {
      cross.store.close();
    }

    const store = new SqliteStore(":memory:");
    const allocator = new FakeAllocator(store);
    const building = {
      ...readyRevision(),
      state: "BUILDING",
      publication: {
        complete: false,
        platform_verified: false,
        verified_at: null,
      },
    } as RuntimeRevisionRecord;
    const revisions = {
      getRevision: () => building,
    } as unknown as RuntimeRevisionService;
    const service = new EnvironmentService({
      store,
      revisions,
      allocations: allocator as unknown as AllocationManager,
      now: () => NOW,
    });
    try {
      await expect(
        service.create(
          principal(),
          REVISION_ID,
          WORKSPACE,
          SPEC.compute,
          SPEC.network,
          "building",
        ),
      ).rejects.toMatchObject({
        code: "not_visible",
      });
      expect(allocator.calls).toBe(0);
      expect(store.listEnvironments(TENANT, 100)).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("ENV002-N3: Execute during CREATING is rejected by the exact ENV001 admission predicate", async () => {
    const f = fixture();
    try {
      const created = await createAllocated(f);
      expect(() =>
        f.service.claimOperation(
          principal(),
          created.environment.env_id,
          "EXECUTE",
          "exec-during-create",
          "hash-exec-during-create",
          created.environment.state_version,
        ),
      ).toThrow(EnvironmentServiceError);
      expect(
        f.store.listEnvironmentHistory(
          created.environment.env_id,
          100,
        ).operations,
      ).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });

  it("ENV002-P2 ENV002-DC-K5: READY requires positive facts and exact RT003 digest before Store commit", async () => {
    const f = fixture();
    try {
      const created = await createAllocated(f);
      const facts = readyFacts(created);
      expect(() =>
        f.service.commitReady(
          principal(),
          createFence(created),
          {
            ...facts,
            rootMaterialized: false,
          } as unknown as EnvironmentReadyFacts,
        ),
      ).toThrow(EnvironmentServiceError);
      expect(() =>
        f.service.commitReady(
          principal(),
          createFence(created),
          {
            ...facts,
            actualDigest: `sha256:${"b".repeat(64)}`,
          } as EnvironmentReadyFacts,
        ),
      ).toThrow(EnvironmentServiceError);

      const ready = f.service.commitReady(
        principal(),
        createFence(created),
        facts,
      );
      expect(ready.state).toBe("READY");
      expect(ready.current_owner_id).toBe(created.ownerId);
      expect(ready.active_operation_id).toBeNull();
      expect(ready.state_version).toBe(1);
    } finally {
      f.store.close();
    }
  });

  it("ENV002-P3 ENV002-N2: operation same-key/same-input observes one op while changed input conflicts before a second claim", async () => {
    const f = fixture();
    try {
      const { ready } = await createReady(f);
      const first = f.service.claimOperation(
        principal(),
        ready.env_id,
        "EXECUTE",
        "exec-request-1",
        "hash-exec-a",
        ready.state_version,
      );
      expect(first.kind).toBe("created");
      expect(first.environment.state_version).toBe(
        ready.state_version + 1,
      );

      const replay = f.service.claimOperation(
        principal(),
        ready.env_id,
        "EXECUTE",
        "exec-request-1",
        "hash-exec-a",
        ready.state_version,
      );
      expect(replay.kind).toBe("replay");
      expect(replay.operation.op_id).toBe(first.operation.op_id);
      expect(replay.operationToken).toBeNull();

      expect(() =>
        f.service.claimOperation(
          principal(),
          ready.env_id,
          "EXECUTE",
          "exec-request-1",
          "hash-exec-b",
          ready.state_version,
        ),
      ).toThrow(EnvironmentServiceError);
      expect(
        f.store.listEnvironmentHistory(ready.env_id, 100).operations
          .filter((op) => op.kind === "EXECUTE"),
      ).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });

  it("ENV002-P5: history is tenant-authorized, deterministic and hard-bounded", async () => {
    const f = fixture();
    try {
      const created = await createAllocated(f);
      const history = f.service.listHistory(
        principal(),
        created.environment.env_id,
        10,
      );
      expect(history.operations.map((op) => op.op_id)).toEqual([
        created.operation.op_id,
      ]);
      expect(() =>
        f.service.listHistory(
          principal(OTHER_TENANT),
          created.environment.env_id,
          10,
        ),
      ).toThrow(EnvironmentServiceError);
      expect(() =>
        f.service.listHistory(
          principal(),
          created.environment.env_id,
          101,
        ),
      ).toThrow(EnvironmentServiceError);
    } finally {
      f.store.close();
    }
  });

  it("ENV002-DC-K3 ENV002-DC-M2: reconstruction is read-only and stale state_version phase mutation grants no effect/replay", async () => {
    const f = fixture();
    try {
      const { ready } = await createReady(f);
      const claim = f.service.claimOperation(
        principal(),
        ready.env_id,
        "EXECUTE",
        "exec-stale",
        "hash-exec-stale",
        ready.state_version,
      );
      if (claim.operationToken == null) {
        throw new Error("new operation must carry a token");
      }
      const staleFence: EnvironmentFence = {
        envId: ready.env_id,
        opId: claim.operation.op_id,
        operationToken: claim.operationToken,
        generation: ready.generation,
        ownerId: ready.current_owner_id ?? null,
        stateVersion: ready.state_version,
      };
      expect(() =>
        f.service.advancePhase(principal(), staleFence),
      ).toThrow(EnvironmentServiceError);

      const calls = f.allocator.calls;
      const recovered =
        f.service.reconstructNonTerminalOperations(principal());
      expect(recovered.some(
        (op) => op.op_id === claim.operation.op_id,
      )).toBe(true);
      expect(f.allocator.calls).toBe(calls);
    } finally {
      f.store.close();
    }
  });

  it("ENV002 execution terminal boundary: outcome recording leaves ALLOC001 ownership live", async () => {
    const f = fixture();
    try {
      const { created, facts, ready } = await createReady(f);
      const claim = f.service.claimOperation(
        principal(),
        ready.env_id,
        "EXECUTE",
        "exec-run",
        "hash-exec-run",
        ready.state_version,
      );
      if (
        claim.operationToken == null ||
        claim.environment.current_owner_id == null
      ) {
        throw new Error("EXECUTE claim requires current owner and writer token");
      }
      const fence: EnvironmentFence = {
        envId: ready.env_id,
        opId: claim.operation.op_id,
        operationToken: claim.operationToken,
        generation: ready.generation,
        ownerId: claim.environment.current_owner_id,
        stateVersion: claim.environment.state_version,
      };
      const execution = f.service.admitExecution(
        principal(),
        fence,
        {
          agentIncarnationId:
            facts.owner.agent_incarnation_id,
          spec: SPEC.execution,
        },
      );
      const before = f.store.findLiveAllocation(
        "environment",
        ready.env_id,
        ready.generation,
      );
      expect(before?.state).toBe("live");

      const terminal = f.service.recordExecutionOutcome(
        principal(),
        fence,
        execution.execution_id,
        {
          status: "TERMINAL",
          stdoutRef: "outputs/stdout",
          stderrRef: "outputs/stderr",
          result: { exitCode: 0 },
        },
      );
      expect(terminal.status).toBe("TERMINAL");
      expect(
        f.store.findLiveAllocation(
          "environment",
          ready.env_id,
          ready.generation,
        )?.state,
      ).toBe("live");

      f.service.completeOperation(
        principal(),
        fence,
        "COMPLETED",
        { executionId: execution.execution_id },
      );
      expect(
        f.store.getAllocation(
          created.allocation!.status === "allocated"
            ? created.allocation!.allocation.allocation_id
            : "",
        )?.state,
      ).toBe("live");
    } finally {
      f.store.close();
    }
  });

  it("ENV002-P4 ENV002-N4 ENV002-K6 ENV002-F5: finalized Delete tombstones, removes only this Environment ref and never calls allocation release", async () => {
    const f = fixture();
    try {
      const jobsBefore = f.store.listJobs().length;
      const { created, ready } = await createReady(f);
      f.store.addConsumerReference(
        {
          tenant: TENANT,
          revision_id: REVISION_ID,
          consumer_kind: "job",
          consumer_id: "job-other-consumer",
        },
        "retained",
        NOW,
      );

      const deletion = f.service.claimOperation(
        principal(),
        ready.env_id,
        "DELETE",
        "delete-1",
        "hash-delete-1",
        ready.state_version,
      );
      if (deletion.operationToken == null) {
        throw new Error("new DELETE operation must carry a token");
      }
      if (created.allocation?.status !== "allocated") {
        throw new Error("test requires allocation");
      }
      const allocationId =
        created.allocation.allocation.allocation_id;
      const released = f.store.updateAllocation(
        allocationId,
        { state: "released" },
        NOW,
      );
      expect(released?.state).toBe("released");

      const callsBeforeDelete = f.allocator.calls;
      const deleted = f.service.finalizeDelete(
        principal(),
        {
          envId: ready.env_id,
          opId: deletion.operation.op_id,
          operationToken: deletion.operationToken,
          generation: ready.generation,
          ownerId: deletion.environment.current_owner_id ?? null,
          stateVersion: deletion.environment.state_version,
        },
        {
          kind: "allocation_released",
          allocationId,
        },
        "PENDING",
      );
      expect(deleted.state).toBe("DELETED");
      expect(deleted.deleted_at).toBe(NOW);
      expect(f.service.get(principal(), ready.env_id)).toBeUndefined();
      expect(f.allocator.calls).toBe(callsBeforeDelete);
      expect(f.store.listJobs()).toHaveLength(jobsBefore);

      const references =
        f.store.listConsumerReferences(TENANT, REVISION_ID);
      expect(references.map(
        (fact) =>
          `${fact.reference.consumer_kind}:${fact.reference.consumer_id}`,
      )).toEqual(["job:job-other-consumer"]);
      expect(f.store.getRevision(REVISION_ID)?.state).toBe("READY");

      expect(() =>
        f.service.claimOperation(
          principal(),
          ready.env_id,
          "EXECUTE",
          "after-delete",
          "hash-after-delete",
          deleted.state_version,
        ),
      ).toThrow(EnvironmentServiceError);
    } finally {
      f.store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// ENV002-P1 — review #154/#196: writer-authority idempotency resolution is
// unbounded and durable. A key aged out of the 100-entry history window must
// still resolve to its durable operation: same key+input replays with zero
// effects and zero writer tokens; same key+different input conflicts before
// any effect. Same root class as CHK002 P2-04; the bounded history window
// stays on display/listing paths and the latest-execution admission
// observation only.
// ---------------------------------------------------------------------------

const WINDOW_FILL = 110;

interface AgedHarness {
  f: Fixture;
  readyEnv: ReturnType<EnvironmentService["commitReady"]>;
  aged: EnvironmentOperationClaimResult;
  agedKey: string;
  agedHash: string;
  stateVersion: number;
}

async function agedFixture(
  store: SqliteStore = new SqliteStore(":memory:"),
  fills: number = WINDOW_FILL,
): Promise<AgedHarness> {
  let tick = 0;
  const now = (): Timestamp =>
    new Date(Date.UTC(2026, 10, 4, 8, 0, 0) + tick++ * 1000).toISOString();
  const f = fixture(readyRevision(), { store, now });
  const { ready } = await createReady(f);
  const agedKey = "save-aged-key";
  const agedHash = "hash-save-aged-key";
  const saveCycle = (key: string): EnvironmentOperationClaimResult => {
    const env = f.store.getEnvironment(ready.env_id);
    if (env == null) throw new Error("environment vanished");
    const claim = f.service.claimOperation(
      principal(),
      ready.env_id,
      "SAVE",
      key,
      `hash-${key}`,
      env.state_version,
    );
    if (claim.kind !== "created" || claim.operationToken == null) {
      throw new Error(`fixture SAVE cycle did not admit for ${key}`);
    }
    f.service.completeOperation(
      principal(),
      {
        envId: ready.env_id,
        opId: claim.operation.op_id,
        operationToken: claim.operationToken,
        generation: ready.generation,
        ownerId: claim.environment.current_owner_id ?? null,
        stateVersion: claim.environment.state_version,
      },
      "COMPLETED",
      { fill: key },
    );
    return claim;
  };
  const aged = saveCycle(agedKey);
  for (let i = 0; i < fills; i += 1) saveCycle(`save-fill-${i}`);
  const final = f.store.getEnvironment(ready.env_id);
  if (final == null) throw new Error("environment vanished");
  return {
    f,
    readyEnv: final,
    aged,
    agedKey,
    agedHash,
    stateVersion: final.state_version,
  };
}

function assertWindowAged(h: AgedHarness): EnvironmentOperationClaimResult["operation"][] {
  const window = h.f.store.listEnvironmentHistory(
    h.readyEnv.env_id,
    100,
  ).operations;
  expect(window).toHaveLength(100);
  expect(
    window.find((candidate) => candidate.idempotency_key === h.agedKey),
  ).toBeUndefined();
  return window;
}

describe("ENV002-P1 unbounded durable idempotency resolution (#196)", () => {
  it("AC-P1-1: same key+input aged past the 100-entry window replays with zero effects and zero writer tokens", async () => {
    const h = await agedFixture();
    try {
      const windowBefore = assertWindowAged(h);
      const before = h.f.store.getEnvironment(h.readyEnv.env_id);
      if (before == null) throw new Error("environment vanished");
      const callsBefore = h.f.allocator.calls;

      const replay = h.f.service.claimOperation(
        principal(),
        h.readyEnv.env_id,
        "SAVE",
        h.agedKey,
        h.agedHash,
        h.stateVersion,
      );
      expect(replay.kind).toBe("replay");
      if (replay.kind !== "replay") throw new Error("expected observation");
      expect(replay.operation.op_id).toBe(h.aged.operation.op_id);
      expect(replay.operationToken).toBeNull();
      expect(replay.operation.phase).toBe("COMPLETED");
      expect(replay.operation.idempotency_key).toBe(h.agedKey);
      // Zero effects: no durable delta, no window churn, no allocator call.
      expect(h.f.store.getEnvironment(h.readyEnv.env_id)).toEqual(before);
      expect(
        h.f.store.listEnvironmentHistory(h.readyEnv.env_id, 100).operations,
      ).toEqual(windowBefore);
      expect(h.f.allocator.calls).toBe(callsBefore);
    } finally {
      h.f.store.close();
    }
  });

  it("AC-P1-2: same key+different input aged past the window conflicts before any effect", async () => {
    const h = await agedFixture();
    try {
      assertWindowAged(h);
      const before = h.f.store.getEnvironment(h.readyEnv.env_id);
      if (before == null) throw new Error("environment vanished");
      const callsBefore = h.f.allocator.calls;

      expect(() =>
        h.f.service.claimOperation(
          principal(),
          h.readyEnv.env_id,
          "SAVE",
          h.agedKey,
          `${h.agedHash}-different`,
          h.stateVersion,
        ),
      ).toThrow(EnvironmentServiceError);
      // The aged binding op is untouched and still resolves by its key.
      expect(h.f.store.getEnvironment(h.readyEnv.env_id)).toEqual(before);
      expect(h.f.allocator.calls).toBe(callsBefore);
      const bound = h.f.store.getEnvironmentOperation(h.aged.operation.op_id);
      expect(bound?.input_hash).toBe(h.agedHash);
      expect(bound?.idempotency_key).toBe(h.agedKey);
    } finally {
      h.f.store.close();
    }
  });

  it("AC-P1-3: a fresh key still admits a new operation with a writer token (admit path unchanged)", async () => {
    const h = await agedFixture();
    try {
      assertWindowAged(h);
      const fresh = h.f.service.claimOperation(
        principal(),
        h.readyEnv.env_id,
        "SAVE",
        "save-fresh-after-aged",
        "hash-save-fresh",
        h.stateVersion,
      );
      expect(fresh.kind).toBe("created");
      if (fresh.kind !== "created" || fresh.operationToken == null) {
        throw new Error("expected fresh admission with a writer token");
      }
      expect(fresh.operation.op_id).not.toBe(h.aged.operation.op_id);
      expect(fresh.environment.state_version).toBe(h.stateVersion + 1);
      expect(fresh.environment.active_operation_id).toBe(
        fresh.operation.op_id,
      );
      // The fresh op completes normally through its own token.
      h.f.service.completeOperation(
        principal(),
        {
          envId: h.readyEnv.env_id,
          opId: fresh.operation.op_id,
          operationToken: fresh.operationToken,
          generation: h.readyEnv.generation,
          ownerId: fresh.environment.current_owner_id ?? null,
          stateVersion: fresh.environment.state_version,
        },
        "COMPLETED",
        { fresh: true },
      );
      expect(
        h.f.store.getEnvironmentOperation(fresh.operation.op_id)?.phase,
      ).toBe("COMPLETED");
    } finally {
      h.f.store.close();
    }
  });

  it("AC-P1-3 durability: kill+reopen mid-sequence converges the aged key identically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-env002-p1-"));
    try {
      const dbPath = join(dir, "env002-p1-idempotency.sqlite");
      let envId: string;
      let agedOpId: string;
      let agedKey: string;
      let agedHash: string;
      let stateAtKill: number;
      {
        // Mid-sequence kill: the aged key plus only 40 fill cycles are durable
        // when the process dies; the store handle is dropped without unwind.
        const first = new SqliteStore(dbPath);
        const h = await agedFixture(first, 40);
        envId = h.readyEnv.env_id;
        agedOpId = h.aged.operation.op_id;
        agedKey = h.agedKey;
        agedHash = h.agedHash;
        stateAtKill = h.stateVersion;
        first.close();
      }
      const reopened = new SqliteStore(dbPath);
      try {
        const allocator = new FakeAllocator(reopened);
        const service = new EnvironmentService({
          store: reopened,
          revisions: runtimePort(reopened),
          allocations: allocator as unknown as AllocationManager,
          now: () => NOW,
        });
        const before = reopened.getEnvironment(envId);
        if (before == null) throw new Error("environment vanished");
        const callsBefore = allocator.calls;

        // Same key+input converges to the identical durable operation with
        // zero effects and zero writer tokens.
        const replay = service.claimOperation(
          principal(),
          envId,
          "SAVE",
          agedKey,
          agedHash,
          stateAtKill,
        );
        expect(replay.kind).toBe("replay");
        if (replay.kind !== "replay") throw new Error("expected observation");
        expect(replay.operation.op_id).toBe(agedOpId);
        expect(replay.operationToken).toBeNull();
        expect(reopened.getEnvironment(envId)).toEqual(before);
        expect(allocator.calls).toBe(callsBefore);

        // Same key+different input still conflicts after the restart.
        expect(() =>
          service.claimOperation(
            principal(),
            envId,
            "SAVE",
            agedKey,
            `${agedHash}-different`,
            stateAtKill,
          ),
        ).toThrow(EnvironmentServiceError);
        expect(reopened.getEnvironment(envId)).toEqual(before);

        // The sequence continues: a fresh key admits on the reopened store.
        const fresh = service.claimOperation(
          principal(),
          envId,
          "SAVE",
          "save-post-reopen",
          "hash-post-reopen",
          stateAtKill,
        );
        expect(fresh.kind).toBe("created");
        expect(fresh.operationToken).not.toBeNull();
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
