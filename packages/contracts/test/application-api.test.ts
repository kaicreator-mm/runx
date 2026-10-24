/**
 * API001 Application API Contract tests.
 *
 * Each TEST_MATRIX.yaml case_key is present verbatim in a test title. These
 * tests exercise pure schemas/predicates only; they do not prove HTTP,
 * session/Bearer/CSRF, cryptographic assertion transport, CP wiring, UI, or
 * real storage/provider behavior.
 */
import { describe, expect, it } from "vitest";
import {
  APPLICATION_API_CONTRACT_VERSION,
  ApplicationAcceptedOperationSchema,
  ApplicationAllocationReleaseAmbiguitySchema,
  ApplicationAssertionPayloadSchema,
  ApplicationBuildCreateRequestSchema,
  ApplicationBuildStatusResponseSchema,
  ApplicationCheckpointSummaryResponseSchema,
  ApplicationCheckpointSummarySchema,
  ApplicationDeleteRequestSchema,
  ApplicationEnvironmentCreateRequestSchema,
  ApplicationEnvironmentDetailResponseSchema,
  ApplicationEnvironmentListResponseSchema,
  ApplicationEnvironmentViewSchema,
  ApplicationErrorSchema,
  ApplicationExecutionHistoryResponseSchema,
  ApplicationExecutionLogResponseSchema,
  ApplicationExecutionResultResponseSchema,
  ApplicationExecuteRequestSchema,
  ApplicationLifecycleMutationRequestSchema,
  ApplicationOperationOutcomeSchema,
  ApplicationOperationPollResponseSchema,
  ApplicationPrincipalSchema,
  ApplicationResumeCurrentRequestSchema,
  ApplicationRuntimeRevisionDetailResponseSchema,
  ApplicationSaveRequestSchema,
  ApplicationSaveThenReleaseRequestSchema,
  ApplicationTransientEvidenceAccessSchema,
  ApplicationWorkspaceSummarySchema,
  AdminControlPlaneAssertionSchema,
  DurablePrivateReferenceSchema,
  admitAdminControlPlaneAssertion,
  admitApplicationEnvironmentOperation,
  ambiguousApplicationOutcome,
  applicationActionAllowedAfterTombstone,
  applicationOutcomeFromOperation,
  authorizeApplicationAction,
  checkpointStatusPermitsResume,
  deriveApplicationTenant,
  notVisibleApplicationError,
  resolveApplicationIdempotency,
  safeApplicationError,
  saveOutcomePreservesReleaseTruth,
  type ApplicationAction,
  type ApplicationAssertionExpectedBinding,
  type ApplicationAssertionVerifier,
  type ApplicationPrincipal,
} from "../src/application-api.ts";
import {
  BuildOperationSchema,
  BuildRequestSchema,
  ManifestDigestSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeRevisionRecordSchema,
  type BuildOperation,
  type BuildRequest,
  type RuntimeRevisionRecord,
} from "../src/runtime-revision.ts";
import {
  EnvironmentExecutionSchema,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  RuntimeOwnerSchema,
  type Environment,
  type EnvironmentExecution,
  type EnvironmentOperation,
  type RuntimeOwner,
} from "../src/environment.ts";
import {
  CheckpointDescriptorSchema,
  WORKSPACE_CONTRACT_VERSION,
  WORKSPACE_ROOT,
  type CheckpointDescriptor,
} from "../src/checkpoint.ts";

const API_VERSION = APPLICATION_API_CONTRACT_VERSION;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const RUNTIME_DIGEST = ManifestDigestSchema.parse(`sha256:${"d".repeat(64)}`);

function workspace() {
  return ApplicationWorkspaceSummarySchema.parse({
    root: WORKSPACE_ROOT,
    excluded_metadata: [
      "uid",
      "gid",
      "acl",
      "xattr",
      "timestamps",
      "hard_link_identity",
      "outside_root",
      "rootfs",
      "memory",
      "process",
      "foreign_mounts",
    ],
  });
}

function makeBuildRequest(): BuildRequest {
  return BuildRequestSchema.parse({
    request_id: "build-request-1",
    source: {
      source_id: "source-1",
      tenant: "tenant-a",
      context_ref: "tenant-a/context/source-1",
      context_hash: "context-hash-1",
      dockerfile_path: "Dockerfile",
      uploaded_by: "user:alice",
    },
    platform: "linux/amd64",
  });
}

function makeBuildOperation(overrides: Partial<BuildOperation> = {}): BuildOperation {
  return BuildOperationSchema.parse({
    build_id: "build-1",
    source_id: "source-1",
    request_id: "build-request-1",
    input_fingerprint: "fingerprint-1",
    target: null,
    args: {},
    platform: "linux/amd64",
    backend_id: "buildkit",
    backend_version: "1",
    frontend: "dockerfile.v1",
    operation_token: "build-token-1",
    phase: "BUILDING",
    ...overrides,
  });
}

function makeRuntimeRevision(overrides: Partial<RuntimeRevisionRecord> = {}): RuntimeRevisionRecord {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: "runtime-r1",
    tenant: "tenant-a",
    source_kind: "dockerfile",
    source_id: "source-1",
    build_id: "build-1",
    platform: "linux/amd64",
    repository: "registry.internal/tenant-a/app",
    manifest_digest: RUNTIME_DIGEST,
    manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
    created_at: "2026-10-02T00:00:00Z",
    state: "READY",
    publication: {
      complete: true,
      platform_verified: true,
      verified_at: "2026-10-02T00:01:00Z",
    },
    build_token: "build-token-1",
    input_fingerprint: "fingerprint-1",
    ...overrides,
  });
}

function makeEnvironment(overrides: Partial<Environment> = {}): Environment {
  return EnvironmentSchema.parse({
    env_id: "env-1",
    tenant: "tenant-a",
    revision_id: "runtime-r1",
    workspace_contract: {
      root: WORKSPACE_ROOT,
      contract_version: WORKSPACE_CONTRACT_VERSION,
    },
    compute: { cpu: 2, memory_gib: 4, max_seconds: 3600 },
    state: "READY",
    generation: 1,
    state_version: 3,
    current_owner_id: "owner-1",
    current_checkpoint_id: "checkpoint-1",
    ...overrides,
  });
}

function makeOwner(overrides: Partial<RuntimeOwner> = {}): RuntimeOwner {
  return RuntimeOwnerSchema.parse({
    owner_id: "owner-1",
    env_id: "env-1",
    generation: 1,
    allocation: { kind: "lease", lease_id: "lease-1", epoch: 1 },
    node_id: "node-1",
    agent_incarnation_id: "incarnation-1",
    materialization_id: "materialization-1",
    actual_digest: `registry.internal/tenant-a/app@${RUNTIME_DIGEST}`,
    workspace_instance: "workspace-instance-1",
    capability_id: "capability-1",
    enforcer_id: "enforcer-1",
    ...overrides,
  });
}

function makeCheckpoint(overrides: Partial<CheckpointDescriptor> = {}): CheckpointDescriptor {
  return CheckpointDescriptorSchema.parse({
    contract_version: "0.4.0-chk001-r1",
    checkpoint_id: "checkpoint-1",
    tenant: "tenant-a",
    env_id: "env-1",
    checkpoint_revision: 1,
    workspace_contract_version: WORKSPACE_CONTRACT_VERSION,
    runtime: {
      revision_id: "runtime-r1",
      platform: "linux/amd64",
      manifest_digest: RUNTIME_DIGEST,
    },
    archive: {
      sha256: SHA_A,
      size_bytes: 100,
      object_ref: { storage_key: "checkpoint/archive", version_id: "v1" },
    },
    manifest: {
      sha256: SHA_B,
      size_bytes: 20,
      entry_count: 2,
      object_ref: { storage_key: "checkpoint/manifest", version_id: "v1" },
    },
    produced_by: {
      op_id: "op-save",
      owner_id: "owner-1",
      generation: 1,
      state_version: 3,
    },
    committed_at: "2026-10-02T00:02:00Z",
    ...overrides,
  });
}

function makeOperation(overrides: Partial<EnvironmentOperation> = {}): EnvironmentOperation {
  return EnvironmentOperationSchema.parse({
    op_id: "op-1",
    env_id: "env-1",
    expected_generation: 1,
    expected_state_version: 3,
    kind: "EXECUTE",
    idempotency_key: "idempotency-1",
    input_hash: "input-hash-1",
    phase: "ADMITTED",
    pinned_owner_id: "owner-1",
    ...overrides,
  });
}

function makeExecution(overrides: Partial<EnvironmentExecution> = {}): EnvironmentExecution {
  return EnvironmentExecutionSchema.parse({
    execution_id: "execution-1",
    env_id: "env-1",
    owner_id: "owner-1",
    generation: 1,
    agent_incarnation_id: "incarnation-1",
    op_id: "op-1",
    spec: {
      command: ["sh", "-lc", "printf hello"],
      timeout_seconds: 60,
      side_effects: "external",
    },
    status: "ACCEPTED",
    ...overrides,
  });
}

function principal(
  role: "viewer" | "operator" | "admin",
  kind: "user" | "machine" = "user",
): ApplicationPrincipal {
  return ApplicationPrincipalSchema.parse({
    subject:
      kind === "user"
        ? { kind: "user", subject_id: "user-1", username: "alice" }
        : { kind: "machine", subject_id: "machine-1", credential_name: "ci-bot" },
    role,
    tenant: "tenant-a",
  });
}

function scope(
  tenant = "tenant-a",
  overrides: {
    visible_to_principal?: boolean;
    private_fact?: boolean;
    admin_cross_tenant?: { requested: true; audit_reason: string } | null;
  } = {},
) {
  return {
    tenant,
    object_id: "object-1",
    visible_to_principal: overrides.visible_to_principal ?? true,
    private_fact: overrides.private_fact ?? false,
    admin_cross_tenant: overrides.admin_cross_tenant ?? null,
  };
}

const ASSERTION_PAYLOAD = ApplicationAssertionPayloadSchema.parse({
  method: "POST",
  path: "/api/v1/environments/env-1/save",
  body_sha256: SHA_C,
  tenant: "tenant-a",
  role: "operator",
  issued_at: "2026-10-02T00:00:00Z",
  // T02 (#605): exactly the bounded maximum assertion window (120s).
  expires_at: "2026-10-02T00:02:00Z",
  nonce: "nonce-1",
  operation_key: "idempotency-1",
});

const ASSERTION = AdminControlPlaneAssertionSchema.parse({
  key_id: "assertion-key-1",
  payload: ASSERTION_PAYLOAD,
  proof: "opaque-verifier-proof",
});

const EXPECTED_ASSERTION: ApplicationAssertionExpectedBinding = {
  method: ASSERTION_PAYLOAD.method,
  path: ASSERTION_PAYLOAD.path,
  body_sha256: ASSERTION_PAYLOAD.body_sha256,
  tenant: ASSERTION_PAYLOAD.tenant,
  role: ASSERTION_PAYLOAD.role,
  operation_key: ASSERTION_PAYLOAD.operation_key,
};

const ACCEPTING_VERIFIER: ApplicationAssertionVerifier = {
  async verify() {
    return { verified: true, nonce_accepted: true };
  },
};

describe("positive:dto-round-trip", () => {
  it("round-trips every frozen application family over upstream domain records", () => {
    const buildRequest = makeBuildRequest();
    expect(
      ApplicationBuildCreateRequestSchema.safeParse({
        api_version: API_VERSION,
        idempotency_key: "build-key-1",
        build: buildRequest,
      }).success,
    ).toBe(true);
    expect(
      ApplicationBuildStatusResponseSchema.safeParse({
        api_version: API_VERSION,
        operation: makeBuildOperation(),
        runtime_revision: null,
        private_evidence: { log_refs: ["private/build/log-1"], evidence_ref: "private/build/evidence-1" },
      }).success,
    ).toBe(true);
    expect(
      ApplicationRuntimeRevisionDetailResponseSchema.safeParse({
        api_version: API_VERSION,
        runtime_revision: makeRuntimeRevision(),
        private_evidence: { log_refs: [], evidence_ref: "private/runtime/evidence-1" },
      }).success,
    ).toBe(true);

    const environment = makeEnvironment();
    const owner = makeOwner();
    const checkpoint = makeCheckpoint();
    const view = {
      environment,
      owner,
      allocation: { allocated: true, allocation: owner.allocation },
      checkpoint: { status: "current", current_checkpoint: checkpoint },
      purge_pending: false,
      workspace: workspace(),
    };
    expect(
      ApplicationEnvironmentCreateRequestSchema.safeParse({
        api_version: API_VERSION,
        idempotency_key: "create-key-1",
        revision_id: "runtime-r1",
        workspace: workspace(),
        compute: { cpu: 2, memory_gib: 4, max_seconds: 3600 },
      }).success,
    ).toBe(true);
    expect(
      ApplicationEnvironmentListResponseSchema.safeParse({
        api_version: API_VERSION,
        environments: [view],
      }).success,
    ).toBe(true);
    expect(
      ApplicationEnvironmentDetailResponseSchema.safeParse({
        api_version: API_VERSION,
        environment: view,
      }).success,
    ).toBe(true);

    const operation = makeOperation();
    const accepted = applicationOutcomeFromOperation(operation);
    expect(
      ApplicationExecuteRequestSchema.safeParse({
        api_version: API_VERSION,
        env_id: "env-1",
        idempotency_key: "execute-key-1",
        expected_generation: 1,
        expected_state_version: 3,
        spec: makeExecution().spec,
      }).success,
    ).toBe(true);
    expect(
      ApplicationAcceptedOperationSchema.safeParse({
        api_version: API_VERSION,
        operation,
        outcome: accepted,
      }).success,
    ).toBe(true);
    expect(
      ApplicationExecutionHistoryResponseSchema.safeParse({
        api_version: API_VERSION,
        env_id: "env-1",
        executions: [makeExecution()],
      }).success,
    ).toBe(true);
    expect(
      ApplicationExecutionLogResponseSchema.safeParse({
        api_version: API_VERSION,
        env_id: "env-1",
        execution_id: "execution-1",
        entries: [{ at: "2026-10-02T00:03:00Z", stream: "stdout", text: "hello" }],
      }).success,
    ).toBe(true);
    expect(
      ApplicationExecutionResultResponseSchema.safeParse({
        api_version: API_VERSION,
        execution: makeExecution({ status: "TERMINAL" }),
        outcome: ApplicationOperationOutcomeSchema.parse({
          operation_id: "op-1",
          state: "succeeded",
          terminal: true,
          error: null,
        }),
      }).success,
    ).toBe(true);

    const lifecycle = [
      {
        api_version: API_VERSION,
        action: "save",
        env_id: "env-1",
        idempotency_key: "save-key-1",
        expected_generation: 1,
        expected_state_version: 3,
      },
      {
        api_version: API_VERSION,
        action: "save_then_release",
        env_id: "env-1",
        idempotency_key: "release-key-1",
        expected_generation: 1,
        expected_state_version: 3,
      },
      {
        api_version: API_VERSION,
        action: "resume_current",
        env_id: "env-1",
        idempotency_key: "resume-key-1",
        expected_generation: 1,
        expected_state_version: 3,
      },
      {
        api_version: API_VERSION,
        action: "delete",
        env_id: "env-1",
        idempotency_key: "delete-key-1",
        expected_generation: 1,
        expected_state_version: 3,
      },
    ];
    for (const request of lifecycle) {
      expect(ApplicationLifecycleMutationRequestSchema.safeParse(request).success).toBe(true);
    }
    expect(ApplicationSaveRequestSchema.safeParse(lifecycle[0]).success).toBe(true);
    expect(ApplicationSaveThenReleaseRequestSchema.safeParse(lifecycle[1]).success).toBe(true);
    expect(ApplicationResumeCurrentRequestSchema.safeParse(lifecycle[2]).success).toBe(true);
    expect(ApplicationDeleteRequestSchema.safeParse(lifecycle[3]).success).toBe(true);

    expect(
      ApplicationOperationPollResponseSchema.safeParse({
        api_version: API_VERSION,
        operation,
        outcome: accepted,
        environment_state: "READY",
      }).success,
    ).toBe(true);
    expect(
      ApplicationCheckpointSummaryResponseSchema.safeParse({
        api_version: API_VERSION,
        env_id: "env-1",
        checkpoint: { status: "current", current_checkpoint: checkpoint },
      }).success,
    ).toBe(true);
  });
});

describe("positive:ui-machine-equivalent-outcome", () => {
  it("has one client-neutral strict outcome schema for user and machine principals", () => {
    const operation = makeOperation({ phase: "RUNNING" });
    const dto = {
      api_version: API_VERSION,
      operation,
      outcome: applicationOutcomeFromOperation(operation),
      environment_state: "READY",
    };
    expect(ApplicationOperationPollResponseSchema.parse(dto)).toEqual(
      ApplicationOperationPollResponseSchema.parse(dto),
    );
    expect(
      ApplicationOperationPollResponseSchema.safeParse({ ...dto, client_mode: "machine" }).success,
    ).toBe(false);
    expect(
      authorizeApplicationAction(principal("operator", "user"), "environment:read", scope()),
    ).toEqual(
      authorizeApplicationAction(principal("operator", "machine"), "environment:read", scope()),
    );
  });
});

describe("positive:allowed-role-action-matrix", () => {
  it("permits viewer reads, own-tenant operator mutation and explicit audited admin cross-tenant access", () => {
    expect(authorizeApplicationAction(principal("viewer"), "environment:read", scope())).toMatchObject({
      allowed: true,
      audit_required: false,
    });
    expect(authorizeApplicationAction(principal("operator"), "environment:save", scope())).toMatchObject({
      allowed: true,
      audit_required: false,
    });
    expect(
      authorizeApplicationAction(
        principal("admin"),
        "environment:delete",
        scope("tenant-b", {
          admin_cross_tenant: { requested: true, audit_reason: "support incident INC-1" },
        }),
      ),
    ).toEqual({ allowed: true, tenant: "tenant-b", audit_required: true });
    expect(
      authorizeApplicationAction(principal("operator", "machine"), "environment:execute", scope()),
    ).toMatchObject({ allowed: true });
  });
});

describe("positive:accepted-poll-terminal-truth", () => {
  it("keeps POST acceptance nonterminal and permits terminal truth only through poll/result shapes", () => {
    const admitted = makeOperation({ phase: "ADMITTED" });
    expect(
      ApplicationAcceptedOperationSchema.safeParse({
        api_version: API_VERSION,
        operation: admitted,
        outcome: applicationOutcomeFromOperation(admitted),
      }).success,
    ).toBe(true);

    const completed = makeOperation({ phase: "COMPLETED" });
    const completedOutcome = applicationOutcomeFromOperation(completed);
    expect(completedOutcome).toMatchObject({ state: "succeeded", terminal: true });
    expect(
      ApplicationAcceptedOperationSchema.safeParse({
        api_version: API_VERSION,
        operation: completed,
        outcome: completedOutcome,
      }).success,
    ).toBe(false);
    expect(
      ApplicationOperationPollResponseSchema.safeParse({
        api_version: API_VERSION,
        operation: completed,
        outcome: completedOutcome,
        environment_state: "READY",
      }).success,
    ).toBe(true);
  });
});

describe("positive:authorized-transient-evidence", () => {
  it("separates transient signed access from durable evidence identity", () => {
    expect(DurablePrivateReferenceSchema.safeParse("private/evidence/e-1").success).toBe(true);
    expect(
      ApplicationTransientEvidenceAccessSchema.safeParse({
        api_version: API_VERSION,
        durable_ref: "private/evidence/e-1",
        signed_url: "https://objects.example/e-1?X-Amz-Signature=temporary",
        expires_at: "2026-10-02T00:10:00Z",
      }).success,
    ).toBe(true);
    expect(
      DurablePrivateReferenceSchema.safeParse(
        "https://objects.example/e-1?X-Amz-Signature=temporary",
      ).success,
    ).toBe(false);
  });
});

describe("negative:viewer-mutation-matrix", () => {
  it("denies every frozen mutation for a viewer", () => {
    const mutations: ApplicationAction[] = [
      "build:create",
      "environment:create",
      "environment:execute",
      "environment:save",
      "environment:release",
      "environment:resume",
      "environment:delete",
    ];
    for (const action of mutations) {
      expect(authorizeApplicationAction(principal("viewer"), action, scope())).toMatchObject({
        allowed: false,
        outcome: "forbidden",
      });
    }
  });
});

describe("negative:operator-cross-tenant", () => {
  it("denies/not-visible operator reads and mutations outside the verified tenant", () => {
    for (const action of ["environment:read", "environment:save"] as const) {
      expect(authorizeApplicationAction(principal("operator"), action, scope("tenant-b"))).toEqual({
        allowed: false,
        outcome: "not_visible",
        reason: "resource not visible",
      });
    }
  });
});

describe("negative:machine-cross-tenant", () => {
  it("applies the same tenant boundary to machine credentials", () => {
    expect(
      authorizeApplicationAction(
        principal("operator", "machine"),
        "environment:execute",
        scope("tenant-b"),
      ),
    ).toMatchObject({ allowed: false, outcome: "not_visible" });
  });
});

describe("negative:guessed-object-id", () => {
  it("fails closed before revealing any guessed foreign object identity", () => {
    const decision = authorizeApplicationAction(
      principal("operator"),
      "checkpoint:read",
      scope("tenant-b", { visible_to_principal: false, private_fact: true }),
    );
    expect(decision).toEqual({
      allowed: false,
      outcome: "not_visible",
      reason: "resource not visible",
    });
    expect(notVisibleApplicationError().message).toBe("resource not visible");
    expect(notVisibleApplicationError().message).not.toContain("object-1");
  });
});

describe("negative:cross-tenant-private-read", () => {
  it("keeps logs/history/revision/checkpoint evidence behind object visibility and tenant scope", () => {
    const privateActions: ApplicationAction[] = [
      "runtime-evidence:read",
      "execution:read",
      "log:read",
      "checkpoint:read",
      "transient-evidence:read",
    ];
    for (const action of privateActions) {
      expect(
        authorizeApplicationAction(
          principal("operator"),
          action,
          scope("tenant-b", { private_fact: true }),
        ),
      ).toMatchObject({ allowed: false, outcome: "not_visible" });
    }
  });
});

describe("negative:request-tenant-override", () => {
  it("never accepts a body/query/header tenant as non-admin authority", () => {
    expect(deriveApplicationTenant(principal("operator"), "tenant-b")).toMatchObject({
      allowed: false,
      outcome: "forbidden",
    });
    expect(deriveApplicationTenant(principal("operator"), "tenant-a")).toEqual({
      allowed: true,
      tenant: "tenant-a",
      audit_required: false,
    });
  });
});

describe("negative:forged-tenant", () => {
  it("rejects assertion tenant tampering before invoking domain authority", async () => {
    const result = await admitAdminControlPlaneAssertion(
      ACCEPTING_VERIFIER,
      ASSERTION,
      { ...EXPECTED_ASSERTION, tenant: "tenant-b" },
      "2026-10-02T00:01:00Z",
    );
    expect(result).toMatchObject({ admitted: false, outcome: "forbidden" });
  });
});

describe("negative:forged-role", () => {
  it("rejects assertion role tampering", async () => {
    const result = await admitAdminControlPlaneAssertion(
      ACCEPTING_VERIFIER,
      ASSERTION,
      { ...EXPECTED_ASSERTION, role: "admin" },
      "2026-10-02T00:01:00Z",
    );
    expect(result).toMatchObject({ admitted: false, outcome: "forbidden" });
  });
});

describe("negative:forged-method-path-body", () => {
  it("rejects every protected request-binding mismatch", async () => {
    const mismatches: ApplicationAssertionExpectedBinding[] = [
      { ...EXPECTED_ASSERTION, method: "DELETE" },
      { ...EXPECTED_ASSERTION, path: "/api/v1/environments/env-2/save" },
      { ...EXPECTED_ASSERTION, body_sha256: SHA_B },
    ];
    for (const expected of mismatches) {
      const result = await admitAdminControlPlaneAssertion(
        ACCEPTING_VERIFIER,
        ASSERTION,
        expected,
        "2026-10-02T00:01:00Z",
      );
      expect(result).toMatchObject({ admitted: false, outcome: "forbidden" });
    }
  });
});

describe("negative:expired-assertion", () => {
  it("rejects an assertion outside its issuance/expiry window", async () => {
    expect(
      await admitAdminControlPlaneAssertion(
        ACCEPTING_VERIFIER,
        ASSERTION,
        EXPECTED_ASSERTION,
        "2026-10-02T00:06:00Z",
      ),
    ).toMatchObject({ admitted: false, outcome: "unauthenticated" });
  });
});

describe("negative:replayed-nonce", () => {
  it("fails closed when verifier policy rejects the nonce", async () => {
    const replayVerifier: ApplicationAssertionVerifier = {
      async verify() {
        return { verified: false, reason: "nonce replayed" };
      },
    };
    expect(
      await admitAdminControlPlaneAssertion(
        replayVerifier,
        ASSERTION,
        EXPECTED_ASSERTION,
        "2026-10-02T00:01:00Z",
      ),
    ).toMatchObject({ admitted: false, outcome: "unauthenticated" });
  });
});

describe("negative:missing-verifier", () => {
  it("does not synthesize authority from headers or a global token", async () => {
    expect(
      await admitAdminControlPlaneAssertion(
        undefined,
        ASSERTION,
        EXPECTED_ASSERTION,
        "2026-10-02T00:01:00Z",
      ),
    ).toMatchObject({ admitted: false, outcome: "unavailable" });
  });
});

describe("negative:unsafe-error-secret", () => {
  it("rejects unsafe public error text and sanitizes credential-shaped input", () => {
    expect(
      ApplicationErrorSchema.safeParse({
        code: "operation_failure",
        message: "Authorization: Bearer secret-token-value",
        retryable: false,
      }).success,
    ).toBe(false);
    const safe = safeApplicationError(
      "operation_failure",
      "Authorization: Bearer eyJaaaaaaaaaaaa.bbbbbbbbbbbb.ccccc",
    );
    expect(safe.message).not.toMatch(/Bearer|eyJ/);
  });
});

describe("negative:unsafe-signed-url", () => {
  it("rejects signed URLs in durable errors/references", () => {
    const signed = "https://objects.example/private?X-Amz-Signature=abcdef";
    expect(DurablePrivateReferenceSchema.safeParse(signed).success).toBe(false);
    expect(
      ApplicationErrorSchema.safeParse({
        code: "operation_failure",
        message: signed,
        retryable: false,
      }).success,
    ).toBe(false);
  });
});

describe("negative:unsafe-foreign-existence", () => {
  it("uses a stable not-visible shape without foreign identifiers", () => {
    const error = notVisibleApplicationError();
    expect(error).toEqual({
      code: "not_visible",
      message: "resource not visible",
      operation_id: null,
      retryable: false,
    });
    expect(JSON.stringify(error)).not.toContain("foreign-env-id");
  });
});

describe("failure:same-key-different-input", () => {
  it("observes same input and conflicts changed immutable input without recapture authority", () => {
    const existing = makeOperation({
      idempotency_key: "same-key",
      input_hash: "input-a",
    });
    expect(
      resolveApplicationIdempotency(existing, {
        idempotency_key: "same-key",
        input_hash: "input-a",
      }),
    ).toMatchObject({ kind: "observe_existing" });
    expect(
      resolveApplicationIdempotency(existing, {
        idempotency_key: "same-key",
        input_hash: "input-b",
      }),
    ).toMatchObject({ kind: "conflict" });
  });
});

describe("failure:save-running-overlap", () => {
  it("preserves ENV001 conflict instead of manufacturing Save acceptance", () => {
    const env = makeEnvironment({ active_operation_id: "op-running" });
    expect(admitApplicationEnvironmentOperation(env, "SAVE")).toMatchObject({
      admitted: false,
      outcome: "conflict",
    });
  });
});

describe("failure:save-failure-not-released", () => {
  it("does not allow a failed Save outcome to imply RELEASED", () => {
    const failed = ApplicationOperationOutcomeSchema.parse({
      operation_id: "op-save",
      state: "failed",
      terminal: true,
      error: safeApplicationError("operation_failure", "save failed", {
        operation_id: "op-save",
      }),
    });
    expect(saveOutcomePreservesReleaseTruth(failed, "READY")).toBe(true);
    expect(saveOutcomePreservesReleaseTruth(failed, "RELEASED")).toBe(false);
  });
});

describe("failure:ambiguous-release-nonterminal", () => {
  it("represents uncertain release as ambiguous and nonterminal, never RELEASED success", () => {
    const ambiguous = ambiguousApplicationOutcome(
      "op-release",
      "checkpoint committed but release effect uncertain",
    );
    expect(ambiguous).toMatchObject({ state: "ambiguous", terminal: false });
    expect(
      ApplicationOperationOutcomeSchema.safeParse({
        ...ambiguous,
        terminal: true,
      }).success,
    ).toBe(false);

    const releasing = makeOperation({
      op_id: "op-release",
      kind: "RELEASE",
      phase: "RUNNING",
    });
    expect(
      ApplicationOperationPollResponseSchema.safeParse({
        api_version: API_VERSION,
        operation: releasing,
        outcome: ambiguous,
        environment_state: "RELEASING",
      }).success,
    ).toBe(true);
  });
});

describe("failure:resume-absent-or-corrupt-no-ready", () => {
  it("distinguishes invalid current-checkpoint states and grants none of them Resume authority", () => {
    for (const status of [
      "absent",
      "missing",
      "corrupt",
      "wrong_environment",
      "wrong_runtime",
      "unavailable",
    ] as const) {
      expect(checkpointStatusPermitsResume(status)).toBe(false);
      expect(
        ApplicationCheckpointSummaryResponseSchema.safeParse({
          api_version: API_VERSION,
          env_id: "env-1",
          checkpoint: { status, current_checkpoint: null },
        }).success,
      ).toBe(true);
    }
    expect(checkpointStatusPermitsResume("current")).toBe(true);
  });
});

describe("failure:tombstone-denies-future-actions", () => {
  it("denies future application authority for a logically deleted Environment", () => {
    const deleted = makeEnvironment({
      state: "DELETED",
      current_owner_id: null,
      active_operation_id: null,
      deleted_at: "2026-10-02T01:00:00Z",
    });
    expect(applicationActionAllowedAfterTombstone(deleted)).toBe(false);
    expect(admitApplicationEnvironmentOperation(deleted, "EXECUTE")).toMatchObject({
      admitted: false,
    });
  });
});

// ---------------------------------------------------------------------------
// #217 Finding B — S0 additive amendment: allocation ambiguous-release
// observation on ApplicationEnvironmentView (dispatch v0.4-API002-OUT1).
// ---------------------------------------------------------------------------

describe("s0-additive:allocation-release-ambiguity (#217)", () => {
  const ambiguity = {
    release_operation_id: "op-release-1",
    checkpoint_id: "checkpoint-1",
    checkpoint_revision: 2,
  };

  function releasingView(overrides: Record<string, unknown> = {}) {
    return {
      environment: makeEnvironment({
        state: "RELEASING",
        active_operation_id: "op-release-1",
        current_checkpoint_id: "checkpoint-1",
      }),
      owner: makeOwner(),
      allocation: { allocated: true, allocation: makeOwner().allocation },
      checkpoint: { status: "current", current_checkpoint: makeCheckpoint({ checkpoint_revision: 2 }) },
      purge_pending: false,
      workspace: workspace(),
      ...overrides,
    };
  }

  it("accepts the observation exactly in the ambiguous window (RELEASING + allocated + the active RELEASE op)", () => {
    expect(ApplicationEnvironmentViewSchema.safeParse(releasingView({ allocation_release_ambiguous: ambiguity })).success).toBe(true);
  });

  it("every pre-amendment view stays valid without the field (zero deletions, backward compatible)", () => {
    expect(ApplicationEnvironmentViewSchema.safeParse(releasingView()).success).toBe(true);
    const plainReady = {
      environment: makeEnvironment(),
      owner: makeOwner(),
      allocation: { allocated: true, allocation: makeOwner().allocation },
      checkpoint: { status: "current", current_checkpoint: makeCheckpoint() },
      purge_pending: false,
      workspace: workspace(),
    };
    const parsed = ApplicationEnvironmentViewSchema.safeParse(plainReady);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect((parsed.data as { allocation_release_ambiguous?: unknown }).allocation_release_ambiguous ?? null).toBeNull();
    }
  });

  it("rejects the observation in non-ambiguous states (adversarial negative: they carry nothing)", () => {
    for (const state of ["CREATING", "READY", "SAVING", "RESUMING", "DELETING", "RELEASED", "DELETED"] as const) {
      const view = releasingView({
        environment: makeEnvironment({
          state,
          active_operation_id: state === "DELETED" ? null : "op-release-1",
          current_checkpoint_id: "checkpoint-1",
        }),
        allocation_release_ambiguous: ambiguity,
      });
      expect(ApplicationEnvironmentViewSchema.safeParse(view).success).toBe(false);
    }
  });

  it("rejects the observation beside a freed allocation fact or a non-active release operation reference", () => {
    // allocated: false beside the observation is untruthful (an unconfirmed
    // release keeps the allocation held) — and breaks allocated <=> owner.
    const freed = releasingView({
      owner: null,
      allocation: { allocated: false, allocation: null },
      allocation_release_ambiguous: ambiguity,
    });
    expect(ApplicationEnvironmentViewSchema.safeParse(freed).success).toBe(false);
    // The observation must reference the environment's active RELEASE op.
    const foreignOp = releasingView({
      environment: makeEnvironment({
        state: "RELEASING",
        active_operation_id: "op-save-other",
        current_checkpoint_id: "checkpoint-1",
      }),
      allocation_release_ambiguous: ambiguity,
    });
    expect(ApplicationEnvironmentViewSchema.safeParse(foreignOp).success).toBe(false);
  });

  it("the observation schema itself is strict: unknown fields are invalid", () => {
    expect(
      ApplicationAllocationReleaseAmbiguitySchema.safeParse({ ...ambiguity, reason: "extra" }).success,
    ).toBe(false);
    expect(ApplicationAllocationReleaseAmbiguitySchema.safeParse(ambiguity).success).toBe(true);
  });
});
