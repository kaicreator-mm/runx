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
): Fixture {
  const store = new SqliteStore(":memory:");
  store.insertPrebuiltReady(revision);
  const allocator = new FakeAllocator(store);
  const service = new EnvironmentService({
    store,
    revisions: runtimePort(store),
    allocations: allocator as unknown as AllocationManager,
    now: () => NOW,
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
