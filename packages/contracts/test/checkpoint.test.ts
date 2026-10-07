/**
 * CHK001 pure contract tests. Every frozen TEST_MATRIX case_key is visible in
 * a test title. These tests do NOT prove real tar/PAX, Linux symlink/mode,
 * object-store durability, SQLite crash safety, or filesystem replacement.
 */
import { describe, expect, it } from "vitest";
import {
  CheckpointDescriptorSchema,
  CheckpointRestoreRequestSchema,
  DurableCheckpointBackingSchema,
  WORKSPACE_CONTRACT_VERSION,
  WORKSPACE_ROOT,
  WorkspaceManifestSchema,
  canInstallStagedRestore,
  checkCheckpointRestoreCompatibility,
  decideCheckpointPublication,
  isCheckpointPublicationAuthorizationIntact,
  resolveCheckpointSaveIdempotency,
  validateWorkspaceManifest,
  validateWorkspaceSeed,
  workspaceManifestIdentity,
  type CheckpointDescriptor,
  type CheckpointPublicationAttempt,
  type CheckpointRestoreRequest,
  type DurableCheckpointBacking,
  type RestoreBackingObservation,
  type WorkspaceManifest,
  type WorkspaceManifestRejectionCode,
  type WorkspaceManifestValidation,
} from "../src/checkpoint.ts";
import {
  EnvironmentIdleFactsSchema,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  RuntimeOwnerSchema,
  environmentOperationInputHash,
  type Environment,
  type EnvironmentOperation,
  type RuntimeOwner,
} from "../src/environment.ts";

const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_C = "c".repeat(64);
const RUNTIME_DIGEST = `sha256:${"d".repeat(64)}` as const;

function makeManifest(entries: WorkspaceManifest["entries"]): WorkspaceManifest {
  return WorkspaceManifestSchema.parse({ contract_version: WORKSPACE_CONTRACT_VERSION, root: WORKSPACE_ROOT, entries });
}

function expectManifestRejectedWithoutIdentity(
  result: WorkspaceManifestValidation,
  code: WorkspaceManifestRejectionCode,
): void {
  expect(result).toMatchObject({ ok: false, code });
  expect("identity_sha256" in result).toBe(false);
}

function makeDescriptor(overrides: Partial<CheckpointDescriptor> = {}): CheckpointDescriptor {
  return CheckpointDescriptorSchema.parse({
    contract_version: "0.4.0-chk001-r1",
    checkpoint_id: "chk-5",
    tenant: "tenant-a",
    env_id: "env-1",
    checkpoint_revision: 5,
    workspace_contract_version: WORKSPACE_CONTRACT_VERSION,
    runtime: { revision_id: "runtime-r5", platform: "linux/amd64", manifest_digest: RUNTIME_DIGEST },
    archive: { sha256: HEX_A, size_bytes: 100, object_ref: { storage_key: "checkpoints/chk-5/archive", version_id: "v1" } },
    manifest: { sha256: HEX_B, size_bytes: 20, entry_count: 2, object_ref: { storage_key: "checkpoints/chk-5/manifest", version_id: "v1" } },
    produced_by: { op_id: "op-save", owner_id: "owner-1", generation: 1, state_version: 3 },
    committed_at: "2026-10-02T00:00:00Z",
    ...overrides,
  });
}

function makeRestoreRequest(overrides: Partial<CheckpointRestoreRequest> = {}): CheckpointRestoreRequest {
  return CheckpointRestoreRequestSchema.parse({
    tenant: "tenant-a",
    env_id: "env-1",
    current_ref: { checkpoint_id: "chk-5", checkpoint_revision: 5 },
    workspace_contract_version: WORKSPACE_CONTRACT_VERSION,
    runtime_revision_id: "runtime-r5",
    runtime_platform: "linux/amd64",
    runtime_manifest_digest: RUNTIME_DIGEST,
    ...overrides,
  });
}

function makeBackingObservation(overrides: Partial<RestoreBackingObservation> = {}): RestoreBackingObservation {
  return {
    available: true,
    archive_sha256: HEX_A,
    archive_size_bytes: 100,
    manifest_sha256: HEX_B,
    manifest_size_bytes: 20,
    ...overrides,
  };
}

function makeEnvironment(overrides: Partial<Environment> = {}): Environment {
  return EnvironmentSchema.parse({
    env_id: "env-1",
    tenant: "tenant-a",
    revision_id: "runtime-r5",
    workspace_contract: { root: WORKSPACE_ROOT, contract_version: WORKSPACE_CONTRACT_VERSION },
    compute: { cpu: 2, memory_gib: 4, max_seconds: 3600 },
    state: "SAVING",
    generation: 1,
    state_version: 3,
    current_owner_id: "owner-1",
    active_operation_id: "op-save",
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
    agent_incarnation_id: "inc-1",
    materialization_id: "mat-1",
    actual_digest: `registry/app@${RUNTIME_DIGEST}`,
    workspace_instance: "workspace-1",
    capability_id: "cap-1",
    enforcer_id: "enf-1",
    ...overrides,
  });
}

function makeSaveOperation(overrides: Partial<EnvironmentOperation> = {}): EnvironmentOperation {
  return EnvironmentOperationSchema.parse({
    op_id: "op-save",
    env_id: "env-1",
    expected_generation: 1,
    expected_state_version: 3,
    kind: "SAVE",
    idempotency_key: "save-key",
    input_hash: environmentOperationInputHash({ env_id: "env-1" }),
    phase: "RUNNING",
    pinned_owner_id: "owner-1",
    ...overrides,
  });
}

function makeDurableBacking(overrides: Partial<DurableCheckpointBacking> = {}): DurableCheckpointBacking {
  return DurableCheckpointBackingSchema.parse({
    object_present: true,
    put_completed: true,
    readback_completed: true,
    expected_archive_sha256: HEX_A,
    observed_archive_sha256: HEX_A,
    expected_archive_size_bytes: 100,
    observed_archive_size_bytes: 100,
    expected_manifest_sha256: HEX_B,
    observed_manifest_sha256: HEX_B,
    expected_manifest_size_bytes: 20,
    observed_manifest_size_bytes: 20,
    ...overrides,
  });
}

const ATTEMPT: CheckpointPublicationAttempt = {
  tenant: "tenant-a",
  env_id: "env-1",
  expected_generation: 1,
  expected_state_version: 3,
  expected_owner_id: "owner-1",
  expected_op_id: "op-save",
  reserved_revision: 5,
  current_published_revision: 4,
  expected_archive_sha256: HEX_A,
  expected_archive_size_bytes: 100,
  expected_manifest_sha256: HEX_B,
  expected_manifest_size_bytes: 20,
  idempotency_key: "save-key",
  input_hash: "input-hash",
};

const IDLE = EnvironmentIdleFactsSchema.parse({
  shell_parent_exited: true,
  owned_descendants_reaped: true,
  owned_container_reaped: true,
  gate_torn_down: true,
});

function publication(
  backing: DurableCheckpointBacking,
  attempt: CheckpointPublicationAttempt = ATTEMPT,
  env = makeEnvironment(),
  descriptor = makeDescriptor(),
) {
  return decideCheckpointPublication({
    attempt,
    descriptor,
    environment: env,
    owner: makeOwner(),
    operation: makeSaveOperation(),
    idle: IDLE,
    backing,
  });
}

// Positive group.
describe("CHK001 Positive", () => {
  it("[positive:nested-tree] canonical identity is deterministic for equivalent nested trees", () => {
    const a = makeManifest([
      { kind: "file", path: "src/app.ts", mode: 0o644, size_bytes: 4, sha256: HEX_A },
      { kind: "directory", path: "src", mode: 0o755 },
    ]);
    const b = makeManifest([...a.entries].reverse());
    const aResult = validateWorkspaceManifest(a);
    const bResult = validateWorkspaceManifest(b);
    expect(aResult.ok).toBe(true);
    expect(bResult.ok).toBe(true);
    if (!aResult.ok || !bResult.ok) throw new Error("valid manifests must produce validated identity inputs");
    expect(workspaceManifestIdentity(aResult.manifest)).toBe(workspaceManifestIdentity(bResult.manifest));
    expect(aResult.identity_sha256).toBe(bResult.identity_sha256);
  });

  it("[positive:text-binary] file identity is bytes/hash based, not text encoding based", () => {
    const manifest = makeManifest([{ kind: "file", path: "blob.bin", mode: 0o644, size_bytes: 3, sha256: HEX_A }]);
    const result = validateWorkspaceManifest(manifest);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.entries[0]).toMatchObject({ size_bytes: 3, sha256: HEX_A });
  });

  it("[positive:executable-mode] ordinary POSIX executable mode is represented", () => {
    const manifest = makeManifest([{ kind: "file", path: "bin/run", mode: 0o755, size_bytes: 1, sha256: HEX_A }]);
    expect(validateWorkspaceManifest(manifest).ok).toBe(true);
    expect(manifest.entries[0]).toMatchObject({ mode: 0o755 });
  });

  it("[positive:symlink-target] symlink target remains opaque even when it points outside", () => {
    const manifest = makeManifest([{ kind: "symlink", path: "latest", target: "../../outside/opaque" }]);
    expect(validateWorkspaceManifest(manifest).ok).toBe(true);
  });

  it("[positive:compatible-current-descriptor] exact pinned descriptor is restore-compatible", () => {
    expect(checkCheckpointRestoreCompatibility(makeRestoreRequest(), makeDescriptor(), makeBackingObservation())).toMatchObject({ compatible: true });
  });

  it("[positive:publication-commit] durable backing plus exact current fence permits pointer commit", () => {
    const result = publication(makeDurableBacking());
    expect(result).toMatchObject({ allowed: true });
    if (!result.allowed) throw new Error("valid publication must be authorized");
    expect(result.authorization.expected_current_revision).toBe(4);
    expect(result.authorization.next_current).toEqual({ checkpoint_id: "chk-5", checkpoint_revision: 5 });
    expect(result.authorization.descriptor).toEqual(makeDescriptor());
    expect(isCheckpointPublicationAuthorizationIntact(result.authorization)).toBe(true);
  });
});

// Negative group.
describe("CHK001 Negative", () => {
  // CHK002 Q1 binding (CONTROLLER_ADJUDICATION 5968866987): publication is
  // authorized only from SAVING with a SAVE operation; every other state denies.
  it("[negative:ready-not-saving] a READY environment denies Save publication with environment_not_saving", () => {
    expect(publication(makeDurableBacking(), ATTEMPT, makeEnvironment({ state: "READY" }))).toMatchObject({ allowed: false, code: "environment_not_saving" });
  });

  it("[negative:other-transitional-states] CREATING/RELEASING/RESUMING/DELETING deny Save publication", () => {
    for (const state of ["CREATING", "RELEASING", "RESUMING", "DELETING"] as const) {
      expect(publication(makeDurableBacking(), ATTEMPT, makeEnvironment({ state }))).toMatchObject({ allowed: false, code: "environment_not_saving" });
    }
  });

  it("[negative:saving-non-save-op] SAVING with a non-SAVE active operation denies publication", () => {
    const operation = makeSaveOperation();
    expect(publication(makeDurableBacking(), ATTEMPT, makeEnvironment(), makeDescriptor())).toMatchObject({ allowed: true });
    const nonSave = { ...operation, kind: "EXECUTE" as const };
    expect(decideCheckpointPublication({
      attempt: ATTEMPT,
      descriptor: makeDescriptor(),
      environment: makeEnvironment(),
      owner: makeOwner(),
      operation: nonSave,
      idle: IDLE,
      backing: makeDurableBacking(),
    })).toMatchObject({ allowed: false, code: "operation_not_save" });
  });
  it("[negative:special-entry] unsupported special kind rejects the whole manifest", () => {
    const result = validateWorkspaceManifest({ contract_version: WORKSPACE_CONTRACT_VERSION, root: WORKSPACE_ROOT, entries: [{ kind: "fifo", path: "pipe" }] });
    expect(result).toMatchObject({ ok: false, code: "unsupported_entry_kind" });
  });

  it("[negative:absolute-path] absolute, drive-like and backslash paths reject", () => {
    for (const path of ["/etc/passwd", "C:/secret", "\\server\\share"]) {
      const result = validateWorkspaceManifest({ contract_version: WORKSPACE_CONTRACT_VERSION, root: WORKSPACE_ROOT, entries: [{ kind: "directory", path, mode: 0o755 }] });
      expect(result).toMatchObject({ ok: false, code: "unsafe_path" });
    }
  });

  it("[negative:parent-traversal] parent traversal is never normalized into the root", () => {
    const result = validateWorkspaceManifest({ contract_version: WORKSPACE_CONTRACT_VERSION, root: WORKSPACE_ROOT, entries: [{ kind: "directory", path: "a/../b", mode: 0o755 }] });
    expect(result).toMatchObject({ ok: false, code: "unsafe_path" });
  });

  it("[negative:duplicate-path] duplicate canonical member rejects the complete manifest and cannot yield identity", () => {
    const manifest = makeManifest([
      { kind: "directory", path: "src", mode: 0o755 },
      { kind: "directory", path: "src", mode: 0o755 },
    ]);
    expectManifestRejectedWithoutIdentity(validateWorkspaceManifest(manifest), "duplicate_path");
  });

  it("[negative:link-ancestor-write] descendant below a symlink is rejected regardless of entry order and cannot yield identity", () => {
    const manifest = makeManifest([
      { kind: "file", path: "link/file", mode: 0o644, size_bytes: 1, sha256: HEX_A },
      { kind: "symlink", path: "link", target: "/opaque" },
    ]);
    expectManifestRejectedWithoutIdentity(validateWorkspaceManifest(manifest), "link_ancestor_write");
  });

  it("[negative:wrong-tenant] another tenant is incompatible", () => {
    expect(checkCheckpointRestoreCompatibility(makeRestoreRequest(), makeDescriptor({ tenant: "tenant-b" }), makeBackingObservation())).toMatchObject({ compatible: false, code: "wrong_tenant" });
  });

  it("[negative:wrong-environment] another Environment is incompatible", () => {
    expect(checkCheckpointRestoreCompatibility(makeRestoreRequest(), makeDescriptor({ env_id: "env-2" }), makeBackingObservation())).toMatchObject({ compatible: false, code: "wrong_environment" });
  });

  it("[negative:wrong-revision] unexpected pinned checkpoint revision is incompatible", () => {
    expect(checkCheckpointRestoreCompatibility(makeRestoreRequest(), makeDescriptor({ checkpoint_revision: 4 }), makeBackingObservation())).toMatchObject({ compatible: false, code: "wrong_revision" });
  });

  it("[negative:wrong-platform] runtime platform mismatch rejects restore", () => {
    expect(checkCheckpointRestoreCompatibility(makeRestoreRequest({ runtime_platform: "linux/arm64" }), makeDescriptor(), makeBackingObservation())).toMatchObject({ compatible: false, code: "wrong_platform" });
  });

  it("[negative:unsupported-workspace-version] unknown workspace version rejects the manifest", () => {
    expect(validateWorkspaceManifest({ contract_version: "future", root: WORKSPACE_ROOT, entries: [] })).toMatchObject({ ok: false, code: "unsupported_workspace_version" });
  });

  it("[negative:corrupt-archive] archive hash mismatch rejects restore", () => {
    expect(checkCheckpointRestoreCompatibility(makeRestoreRequest(), makeDescriptor(), makeBackingObservation({ archive_sha256: HEX_C }))).toMatchObject({ compatible: false, code: "corrupt_archive" });
  });

  it("[negative:corrupt-manifest] manifest hash mismatch rejects restore", () => {
    expect(checkCheckpointRestoreCompatibility(makeRestoreRequest(), makeDescriptor(), makeBackingObservation({ manifest_sha256: HEX_C }))).toMatchObject({ compatible: false, code: "corrupt_manifest" });
  });

  it("[negative:size-mismatch] backing size mismatch rejects restore", () => {
    expect(checkCheckpointRestoreCompatibility(makeRestoreRequest(), makeDescriptor(), makeBackingObservation({ archive_size_bytes: 99 }))).toMatchObject({ compatible: false, code: "size_mismatch" });
  });

  it("[negative:quota-overflow] count/file/total limits reject rather than truncate and cannot yield identity", () => {
    const manifest = makeManifest([{ kind: "file", path: "big", mode: 0o644, size_bytes: 10, sha256: HEX_A }]);
    expectManifestRejectedWithoutIdentity(
      validateWorkspaceManifest(manifest, { max_entries: 1, max_file_bytes: 9, max_total_file_bytes: 100 }),
      "file_size_overflow",
    );
    expectManifestRejectedWithoutIdentity(
      validateWorkspaceManifest(manifest, { max_entries: 1, max_file_bytes: 10, max_total_file_bytes: 9 }),
      "total_size_overflow",
    );
    expectManifestRejectedWithoutIdentity(
      validateWorkspaceManifest(
        makeManifest([...manifest.entries, { kind: "directory", path: "d", mode: 0o755 }]),
        { max_entries: 1, max_file_bytes: 10, max_total_file_bytes: 10 },
      ),
      "entry_count_overflow",
    );
  });

  it("[negative:rejected-descriptor-no-install] incompatible descriptor never authorizes install", () => {
    const compatibility = checkCheckpointRestoreCompatibility(makeRestoreRequest(), makeDescriptor({ tenant: "tenant-b" }), makeBackingObservation());
    expect(canInstallStagedRestore(compatibility, { complete: true, safe_layout: true, manifest_rechecked: true, same_filesystem_install: true })).toBe(false);
  });

  it("[negative:outside-root] outside-root sentinel cannot become a workspace member", () => {
    const result = validateWorkspaceManifest({ contract_version: WORKSPACE_CONTRACT_VERSION, root: WORKSPACE_ROOT, entries: [{ kind: "file", path: "../outside-sentinel", mode: 0o644, size_bytes: 1, sha256: HEX_A }] });
    expect(result).toMatchObject({ ok: false, code: "unsafe_path" });
  });
});

// Failure-oracle group.
describe("CHK001 Failure oracles", () => {
  it("[failure:failed-upload-keeps-c1] failed upload cannot advance current", () => {
    expect(publication(makeDurableBacking({ put_completed: false }))).toMatchObject({ allowed: false, code: "backing_not_durable" });
  });

  it("[failure:crash-before-pointer-keeps-c1] object presence alone is not currentness", () => {
    expect(publication(makeDurableBacking({ object_present: true, readback_completed: false }))).toMatchObject({ allowed: false, code: "backing_not_durable" });
  });

  it("[failure:stale-cas-keeps-c1] stale state_version fence cannot publish", () => {
    expect(publication(makeDurableBacking(), ATTEMPT, makeEnvironment({ state_version: 4 }))).toMatchObject({ allowed: false, code: "state_version_mismatch" });
  });

  it("[failure:response-loss-same-key-same-op] same key/input observes the existing durable operation", () => {
    const existing = { idempotency_key: "save-key", input_hash: "hash-1", checkpoint_id: "chk-5" };
    expect(resolveCheckpointSaveIdempotency(existing, { idempotency_key: "save-key", input_hash: "hash-1" })).toMatchObject({ kind: "observe_existing", existing });
  });

  it("[failure:revision-never-regresses] equal/regressing revision is denied while gaps remain legal", () => {
    expect(publication(makeDurableBacking(), { ...ATTEMPT, reserved_revision: 4, current_published_revision: 4 }, makeEnvironment(), makeDescriptor({ checkpoint_revision: 4 }))).toMatchObject({ allowed: false, code: "revision_not_monotonic" });
    expect(publication(makeDurableBacking(), { ...ATTEMPT, reserved_revision: 9, current_published_revision: 4 }, makeEnvironment(), makeDescriptor({ checkpoint_revision: 9 }))).toMatchObject({ allowed: true });
  });

  it("[failure:no-pointer-before-durable-backing] incomplete readback/hash facts deny pointer advance", () => {
    expect(publication(makeDurableBacking({ observed_archive_sha256: HEX_C }))).toMatchObject({ allowed: false, code: "backing_not_durable" });
  });

  it("[failure:partial-restore-no-install-or-ready] partial staging stays private and cannot install", () => {
    const compatibility = checkCheckpointRestoreCompatibility(makeRestoreRequest(), makeDescriptor(), makeBackingObservation());
    expect(canInstallStagedRestore(compatibility, { complete: false, safe_layout: true, manifest_rechecked: true, same_filesystem_install: true })).toBe(false);
  });
});

// Additional FAILURE_MATRIX contract distinctions and independent-review repairs.
describe("CHK001 bounded failure distinctions", () => {
  it("distinguishes absent current from missing descriptor/backing", () => {
    expect(checkCheckpointRestoreCompatibility(makeRestoreRequest({ current_ref: null }), undefined, undefined)).toMatchObject({ compatible: false, code: "absent_current" });
    expect(checkCheckpointRestoreCompatibility(makeRestoreRequest(), undefined, undefined)).toMatchObject({ compatible: false, code: "missing_descriptor" });
    expect(checkCheckpointRestoreCompatibility(makeRestoreRequest(), makeDescriptor(), undefined)).toMatchObject({ compatible: false, code: "missing_backing" });
  });

  it("persisted descriptor rejects signed URLs/transient transport fields", () => {
    const candidate = { ...makeDescriptor(), signed_url: "https://example.invalid/signed?token=secret" };
    expect(CheckpointDescriptorSchema.safeParse(candidate).success).toBe(false);
  });

  it("source seeding uses the same safe layout and rejects hook/ENTRYPOINT fields", () => {
    const manifest = makeManifest([]);
    expect(validateWorkspaceSeed({ manifest, entrypoint: ["/bin/sh"] })).toMatchObject({ ok: false, code: "invalid_schema" });
    expect(validateWorkspaceSeed({ manifest: { ...manifest, entries: [{ kind: "file", path: "../outside", mode: 0o644, size_bytes: 1, sha256: HEX_A }] } })).toMatchObject({ ok: false, code: "invalid_schema" });
  });

  it("review:R2 descriptor revision/membership/producer/integrity substitutions are denied", () => {
    const descriptor = makeDescriptor();
    const changedDescriptors: CheckpointDescriptor[] = [
      makeDescriptor({ checkpoint_revision: 6 }),
      makeDescriptor({ tenant: "tenant-b" }),
      makeDescriptor({ env_id: "env-2" }),
      makeDescriptor({ produced_by: { ...descriptor.produced_by, op_id: "op-other" } }),
      makeDescriptor({ produced_by: { ...descriptor.produced_by, owner_id: "owner-other" } }),
      makeDescriptor({ produced_by: { ...descriptor.produced_by, generation: 2 } }),
      makeDescriptor({ produced_by: { ...descriptor.produced_by, state_version: 4 } }),
      makeDescriptor({ archive: { ...descriptor.archive, sha256: HEX_C } }),
      makeDescriptor({ archive: { ...descriptor.archive, size_bytes: 101 } }),
      makeDescriptor({ manifest: { ...descriptor.manifest, sha256: HEX_C } }),
      makeDescriptor({ manifest: { ...descriptor.manifest, size_bytes: 21 } }),
    ];
    for (const changed of changedDescriptors) {
      expect(publication(makeDurableBacking(), ATTEMPT, makeEnvironment(), changed)).toMatchObject({
        allowed: false,
        code: "descriptor_mismatch",
      });
    }
  });

  it("review:R2 verified backing expectations must match the reserved descriptor facts", () => {
    expect(
      publication(makeDurableBacking({ expected_archive_sha256: HEX_C, observed_archive_sha256: HEX_C })),
    ).toMatchObject({ allowed: false, code: "descriptor_mismatch" });
  });

  it("review:R2 manifest-size mismatch denies publication", () => {
    expect(publication(makeDurableBacking({ observed_manifest_size_bytes: 21 }))).toMatchObject({
      allowed: false,
      code: "backing_not_durable",
    });
  });

  it("review:R2 authorization detects descriptor substitution before atomic publish", () => {
    const result = publication(makeDurableBacking());
    expect(result).toMatchObject({ allowed: true });
    if (!result.allowed) throw new Error("valid publication must be authorized");
    const substituted = {
      ...result.authorization,
      descriptor: makeDescriptor({ checkpoint_revision: 6 }),
    } as typeof result.authorization;
    expect(isCheckpointPublicationAuthorizationIntact(substituted)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// RES001 release-internal publication scope (CONTROLLER_ADJUDICATION 5979682447
// Q1-A): decideCheckpointPublication admits (RELEASING + RELEASE + the bound
// same-token internal-save fact) only, with typed denials. Every historical
// SAVING+SAVE check is byte-identical when the fact is absent.
// ---------------------------------------------------------------------------

function makeReleaseOperation(overrides: Partial<EnvironmentOperation> = {}): EnvironmentOperation {
  return makeSaveOperation({ kind: "RELEASE", idempotency_key: "release-key", ...overrides });
}

function releasePublication(
  release_internal_save: { release_op_id: string } | undefined,
  attempt: CheckpointPublicationAttempt = ATTEMPT,
  env = makeEnvironment({ state: "RELEASING" }),
  operation = makeReleaseOperation({ phase: "RUNNING" }),
) {
  return decideCheckpointPublication({
    attempt,
    descriptor: makeDescriptor(),
    environment: env,
    owner: makeOwner(),
    operation,
    idle: IDLE,
    backing: makeDurableBacking(),
    release_internal_save,
  });
}

describe("RES001 release-internal publication scope (Q1-A)", () => {
  it("[res001-positive:releasing-release-bound-fact] RELEASING + active RELEASE op + same-token internal-save fact admits publication", () => {
    const result = releasePublication({ release_op_id: ATTEMPT.expected_op_id });
    expect(result).toMatchObject({ allowed: true });
    if (!result.allowed) throw new Error("release-internal publication must be authorized");
    expect(isCheckpointPublicationAuthorizationIntact(result.authorization)).toBe(true);
  });

  it("[res001-negative:ready-with-release-fact] READY with a release-internal fact denies with environment_not_releasing", () => {
    expect(releasePublication({ release_op_id: ATTEMPT.expected_op_id }, ATTEMPT, makeEnvironment({ state: "READY" })))
      .toMatchObject({ allowed: false, code: "environment_not_releasing" });
  });

  it("[res001-negative:saving-with-release-fact] SAVING with a release-internal fact denies (never admits a SAVING release)", () => {
    expect(releasePublication({ release_op_id: ATTEMPT.expected_op_id }, ATTEMPT, makeEnvironment()))
      .toMatchObject({ allowed: false, code: "environment_not_releasing" });
  });

  it("[res001-negative:releasing-public-save-no-fact] RELEASING + public SAVE without the fact denies with environment_not_saving (historical authority byte-identical)", () => {
    expect(decideCheckpointPublication({
      attempt: ATTEMPT,
      descriptor: makeDescriptor(),
      environment: makeEnvironment({ state: "RELEASING" }),
      owner: makeOwner(),
      operation: makeSaveOperation(),
      idle: IDLE,
      backing: makeDurableBacking(),
    })).toMatchObject({ allowed: false, code: "environment_not_saving" });
  });

  it("[res001-negative:releasing-release-without-fact] RELEASING + RELEASE op without the bound internal-save fact denies", () => {
    expect(releasePublication(undefined))
      .toMatchObject({ allowed: false, code: "environment_not_saving" });
  });

  it("[res001-negative:releasing-save-with-fact] RELEASING + public SAVE with a release fact denies with operation_not_release", () => {
    expect(releasePublication({ release_op_id: ATTEMPT.expected_op_id }, ATTEMPT, makeEnvironment({ state: "RELEASING" }), makeSaveOperation()))
      .toMatchObject({ allowed: false, code: "operation_not_release" });
  });

  it("[res001-negative:foreign-release-token] the internal-save fact must bind the same RELEASE op token as the attempt", () => {
    expect(releasePublication({ release_op_id: "op-other-release" }))
      .toMatchObject({ allowed: false, code: "operation_not_current" });
  });

  it("[res001-negative:release-fact-does-not-relax-shared-fences] the release scope keeps generation/state_version/owner/idle/monotonic checks", () => {
    const base = { release_op_id: ATTEMPT.expected_op_id } as const;
    expect(releasePublication(base, { ...ATTEMPT, expected_generation: 99 })).toMatchObject({ allowed: false, code: "generation_mismatch" });
    expect(releasePublication(base, { ...ATTEMPT, expected_state_version: 99 })).toMatchObject({ allowed: false, code: "state_version_mismatch" });
    expect(releasePublication(base, ATTEMPT, makeEnvironment({ state: "RELEASING", current_owner_id: "owner-2" }))).toMatchObject({ allowed: false, code: "owner_not_current" });
    expect(releasePublication(base, ATTEMPT, makeEnvironment({ state: "RELEASING" }), makeReleaseOperation({ phase: "COMPLETED" }))).toMatchObject({ allowed: false, code: "operation_not_current" });
    expect(decideCheckpointPublication({
      attempt: ATTEMPT,
      descriptor: makeDescriptor(),
      environment: makeEnvironment({ state: "RELEASING" }),
      owner: makeOwner(),
      operation: makeReleaseOperation(),
      idle: IDLE,
      backing: { ...makeDurableBacking(), observed_archive_sha256: HEX_C },
      release_internal_save: base,
    })).toMatchObject({ allowed: false, code: "backing_not_durable" });
  });
});
