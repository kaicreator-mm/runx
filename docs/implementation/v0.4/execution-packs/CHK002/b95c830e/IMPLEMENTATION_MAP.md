# CHK002 implementation map — Workspace Save — P1

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@b95c830e29323ba694485b10533413d23b142483`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

> Analysis snapshot: `version/v0.4.0@31cdf272737c604a31ca62eb5549483b4a41cae2`, tree `37dc9c47be29988faf78a6561f48c1146d0089ed`. ENV003-dependent identifiers and the executable base remain `b95c830e29323ba694485b10533413d23b142483`.

## 1. Live reusable seams

### CHK001 contract — read only

`packages/contracts/src/checkpoint.ts` already owns the public Save semantics needed by CHK002: `WorkspaceManifestSchema`, `WorkspaceManifestLimitsSchema`, `validateWorkspaceManifest`, `canonicalWorkspaceManifest`, `workspaceManifestIdentity`, `CheckpointDescriptorSchema`, `DurableCheckpointBackingSchema`, `isDurableCheckpointBacking`, `CheckpointPublicationAttemptSchema`, `decideCheckpointPublication`, `isCheckpointPublicationAuthorizationIntact`, `resolveCheckpointSaveIdempotency`, `CheckpointCapturePort`, `CheckpointBackingPort`, and `CheckpointPublicationPort`.

Do not duplicate or edit these in CHK002. In particular, Store Tx2 must consume the opaque publication authorization and recheck `isCheckpointPublicationAuthorizationIntact(...)` inside the metadata transaction.

**Binding issue Q1:** the current `decideCheckpointPublication` requires `Environment.state === READY`, while W1-R1 §CHK002 says Tx1 enters `SAVING`. Recommended decision: Controller publishes an explicit authority reconciliation before binding. Builder must not choose locally.

### Existing ENV002 Store/service

`packages/control-plane/src/store/schema.ts` already has:
- `environments.current_checkpoint_id` and `next_checkpoint_revision`;
- Environment states including `SAVING`;
- `environment_operations.kind` including `SAVE`;
- one-active-operation and one-live-execution database authority.

There is no Checkpoint table yet.

`packages/control-plane/src/environments.ts` already has `EnvironmentService.claimOperation(...)` idempotency/history behavior and the current execution admission/outcome authority. CHK002 should not widen that general service. A focused `checkpoint-save.ts` coordinates the CHK002 transaction/transport seams.

### Existing storage backends

`packages/contracts/src/io.ts` already defines `StorageBackend.put/getBytes/head/delete/list/getSignedUrl`. `packages/storage/src/fs.ts` and `oss.ts` implement existing backends. No backend rewrite is required: add a cohesive `packages/storage/src/checkpoints.ts` wrapper that derives op-scoped keys and verifies completed puts by head/readback. It deliberately exposes no checkpoint delete/GC authority.

### Existing CHK003 archive validator

`packages/node-agent/src/checkpoint-restore.ts` already exports `validateCheckpointArchive(...)` against a `ValidatedWorkspaceManifest` and limits. CHK002's PAX writer self-checks the generated archive through this existing validator, invoked with `safety: "capture"` per Q7; do not fork archive membership/path rules. Capture scope is identical to the default install scope in every check except the symlink-target install-safety verdict, which remains restore-time (CHK003) authority and is not weakened.

### ENV003 bound pack — read only until merge

The bound pack at `972e9b8adc8a1d4bac140927cf8ed156710a0c3a:docs/implementation/v0.4/execution-packs/ENV003/4a8ae6f0/` defines the future dedicated `EnvironmentAgentRegistry`, Environment runner, full fence envelope and true-quiescence authority. CHK002 must register through those surfaces after merge and must not modify legacy Job heartbeat/runner semantics. Exact file/symbol/handler anchors are `b95c830e29323ba694485b10533413d23b142483`.

## 2. Provisional new modules (Web transport)

### `packages/node-agent/src/checkpoint-capture.ts`

New file. Recommended exported surface:
- `createCheckpointCapture(...)` strict constructor with filesystem abstraction/limits only; reject restore/release/shell/arbitrary-root capabilities.
- `captureWorkspace(boundOwnerRoot, limits)` where the root is obtained from the ENV003-bound handler, not a wire field.
- `CheckpointCaptureResult = CAPTURED{validated manifest, canonical bytes, PAX bytes, hashes/sizes} | UNSUPPORTED_ENTRY | QUOTA_EXCEEDED | IO_FAILURE` with sanitized evidence.

Algorithm: `lstat` root; remember root `st_dev`; recursively `lstat` children without following links; sort canonical relative paths; never traverse a different `st_dev`; file reads use no-follow/open checks; symlink records `readlink` text only; reject FIFO/socket/device; feed full manifest through CHK001 validation; encode bounded PAX; run `validateCheckpointArchive` against the validated manifest; only then mint CAPTURED.

### `packages/storage/src/checkpoints.ts`

New file. Recommended surface:
- `CheckpointObjectTransport` over an existing `StorageBackend`;
- derives a private key prefix from validated tenant/op/checkpoint identities, e.g. `checkpoints/tenants/<encoded-tenant>/ops/<op-id>/<checkpoint-id>/`;
- writes archive + canonical manifest to unique immutable names;
- `verifyPut(...)` performs `head` + `getBytes`, computes observed sizes/SHA-256 and returns CHK001 `DurableCheckpointBacking` facts;
- no delete/GC method and no arbitrary caller key.

Fs and OSS implementation files remain read-only unless binding finds an actual missing `StorageBackend` semantic; that would be a stop signal rather than scope widening.

### `packages/control-plane/src/checkpoint-save.ts`

New file. Recommended surface:
- `CheckpointSaveService.claim(...)` delegates one dedicated Tx1 Store primitive, returns op token/reserved revision/current owner fence;
- `complete(...)` validates authenticated ENV003 completion/backing/descriptor, computes CHK001 publication decision, and delegates one dedicated Tx2 Store primitive;
- `observe(...)` uses durable op history/idempotency and never redispatches capture for same request key+input;
- constructor admits Environment Store, ENV003 command registry and checkpoint transport/reference authority only; no allocator/provider release dependency.

Do not register public API/CLI/RES flows here.

## 3. S1 local edits — exact analysis-base anchors, zero deleted lines

### `packages/control-plane/src/store/schema.ts`

**DDL anchor:** immediately before the exact comment:

```text
-- Woodpecker agent-lease extras (§14, §21 M7): lease = woodpecker AGENT, not
```

Insert an additive CHK002 table block (binding may add only stricter CHECK/FK clauses, not widen semantics):

```sql
-- CHK002: immutable published checkpoint metadata. Object bytes are outside
-- SQLite; this row exists only after fenced Tx2 publication.
CREATE TABLE IF NOT EXISTS checkpoints (
  checkpoint_id        TEXT PRIMARY KEY,
  tenant               TEXT NOT NULL,
  env_id               TEXT NOT NULL,
  checkpoint_revision  INTEGER NOT NULL,
  descriptor_json      TEXT NOT NULL,
  op_id                 TEXT NOT NULL UNIQUE,
  owner_id              TEXT NOT NULL,
  generation            INTEGER NOT NULL,
  committed_at          TEXT NOT NULL,
  FOREIGN KEY (env_id) REFERENCES environments(env_id),
  CHECK (checkpoint_revision >= 1),
  CHECK (generation >= 1),
  UNIQUE (env_id, checkpoint_revision)
);
```

**Index anchor:** immediately after the exact line:

```text
CREATE INDEX IF NOT EXISTS idx_environment_exec_history ON environment_executions(env_id, created_at, execution_id);
```

Insert:

```sql
CREATE INDEX IF NOT EXISTS idx_checkpoints_env_revision ON checkpoints(env_id, checkpoint_revision);
CREATE INDEX IF NOT EXISTS idx_checkpoints_tenant_env ON checkpoints(tenant, env_id, checkpoint_revision);
```

No existing DDL line is deleted or rewritten.

### `packages/control-plane/src/store/sqlite.ts`

**Store interface anchor:** exact tail:

```text
  listNonTerminalEnvironmentOperations(tenant?: string): EnvironmentOperation[];
}
```

Insert CHK002 method declarations immediately before `listNonTerminalEnvironmentOperations(...)` or immediately before the closing brace, preserving all existing declarations. Recommended dedicated primitives:

```ts
claimCheckpointSave(input: CheckpointSaveClaimInput): CheckpointSaveClaimResult;
publishCheckpoint(input: CheckpointPublishInput): CheckpointPublishResult;
getCheckpoint(checkpointId: string): CheckpointDescriptor | undefined;
```

Types may live in the new `checkpoint-save.ts` or a Store-local type section; **no new contracts public file**.

**Implementation anchor:** exact method start near class tail:

```text
  listNonTerminalEnvironmentOperations(tenant?: string): EnvironmentOperation[] {
```

Insert the CHK002 implementation block immediately before this method, with zero deletions. Both primitives execute inside the existing `environmentImmediate(...)` transaction helper.

Tx1 required transaction checks (exact state predicate is `<BIND_Q1_READY_OR_SAVING>`): current tenant/generation/state-version/current owner/live owner; no active operation; no live execution; request-key/input-hash idempotency; reserve `next_checkpoint_revision`; insert one SAVE operation + op token; update Environment active op/state/current state version atomically. Revision reservation increments even if later Save fails; gaps are valid.

Tx2 required transaction checks: parse descriptor; verify intact CHK001 publication authorization; re-read Environment/owner/op; recheck exact generation/state-version/current owner/active SAVE op; verify reserved revision and prior current revision; reject late/stale completion; `INSERT checkpoints`, update `current_checkpoint_id`, terminalize SAVE op and clear active op/state according to the bound Q1 decision in one transaction. No allocation table mutation and no delete.

Because Q1 is unresolved, the exact `WHERE state = ...` / resulting state lines remain binding-gated and must not be guessed in this draft.

## 4. Other local edits — exact anchors / binding gates

### `packages/storage/src/index.ts`

Current analysis-base export starts with:

```text
export { FsBackend } from "./fs.ts";
export { MemBackend } from "./mem.ts";
```

Insert after the backend exports (or immediately before `ArtifactManager` exports), preserving style:

```ts
export { CheckpointObjectTransport } from "./checkpoints.ts";
export type { CheckpointObjectTransportOptions, VerifiedCheckpointObjects } from "./checkpoints.ts";
```

Final exported names must match the new file; zero deleted lines.

### `packages/control-plane/src/environment-agent-registry.ts` — `b95c830e29323ba694485b10533413d23b142483`

Default expected edit: one additive handler registration for a typed `checkpoint_save_capture` command that accepts only server-owned fence/revision/storage capability facts and resolves the current owner root internally. The registry must validate tenant/generation/owner/incarnation/allocation/op currentness before dispatch. It must not expose raw root paths, raw storage keys, release callbacks or public API routes.

Exact anchor and verbatim insertion are binding-blocked until ENV003 merges. If ENV003 lacks an additive extension seam without changing S0 contracts, stop with `TASK_PACK_DEFECT`; do not overload legacy Job wire.

### `packages/node-agent/src/environment-runner.ts` — `b95c830e29323ba694485b10533413d23b142483`

Default expected edit: one additive command-handler registration delegating to the new `checkpoint-capture.ts` using the registry-owned current Workspace Root after quiescence proves true. It returns capture/backing facts only and leaves the owner/allocation alive.

Exact anchor/signature are binding-blocked. No edits to `packages/node-agent/src/runner.ts`, `main.ts` or legacy Job execution are provisionally required.

## 5. Web/local split

| Path | Transport | Rule |
|---|---|---|
| `packages/node-agent/src/checkpoint-capture.ts` | web | new file |
| `packages/node-agent/test/checkpoint-capture.test.ts` | web | new file |
| `packages/node-agent/test/fixtures/chk002/**` | web | new public-safe fixtures only; privileged fixtures generated at runtime |
| `packages/storage/src/checkpoints.ts` | web | new file |
| `packages/storage/test/checkpoints.test.ts` | web | new file |
| `packages/control-plane/src/checkpoint-save.ts` | web | new file |
| `packages/control-plane/test/checkpoint-save.test.ts` | web | new file |
| `docs/implementation/v0.4/l3/CHK002_workspace-save.md` | web | new file |
| `packages/control-plane/src/store/schema.ts` | local | S1 exact anchors; additive; zero deleted lines |
| `packages/control-plane/src/store/sqlite.ts` | local | S1 exact anchors; additive block; zero deleted lines |
| `packages/storage/src/index.ts` | local | additive export lines; zero deleted lines |
| `packages/control-plane/src/environment-agent-registry.ts` | local | binding-gated S2 additive handler only; zero deleted lines |
| `packages/node-agent/src/environment-runner.ts` | local | binding-gated S3 additive handler only; zero deleted lines |
| `verify/v0.4-chk002/**` | local validator | evidence only after code SHA C |

## 6. Open questions and recommended decisions

**Q1 — READY vs SAVING authority.** Current CHK001 publication predicate requires READY; Task Pack Tx1 says SAVING. **Recommendation:** Controller must issue an explicit authority reconciliation/amendment before binding. Do not choose locally.

**Q2 — ENV003 extension seam without S0 edit.** CHK002 must add Save capture through ENV003 while S0 contracts are frozen. **Recommendation:** bind an internal registry/handler extension point owned by ENV003/CHK002; if cross-package public command schema modification is unavoidable, route a contract amendment rather than editing `packages/contracts` under CHK002.

**Q3 — storage transport shape.** Existing `StorageBackend` is sufficient. **Recommendation:** no Fs/OSS implementation edits; add `CheckpointObjectTransport` wrapper, derive op-scoped keys internally, verify by readback/head, expose no delete.

**Q4 — upload credentials/authority.** **Recommendation:** CP issues only short-lived scoped capability/reference under the reserved op prefix through existing storage credential machinery; node returns immutable refs+hash/size facts; credentials/signed URLs never enter descriptor/evidence.

**Q5 — Checkpoint identity.** **Recommendation:** Tx1 server-side authority generates/reserves checkpoint revision and checkpoint_id deterministically/bounded from env+revision+op; node may not choose identity or revision.

**Q6 — publication after orphan bytes.** **Recommendation:** never recover by scanning object storage. Restart observes durable SAVE op/current pointer; unresolved in-flight op requires explicit verification/retry path, and object presence alone remains non-authoritative. No GC in CHK002.

## 7. L3/evidence

L3 must map Q1's final bound state transition; exact ENV003 handler symbols; Tx1/Tx2 transaction statements; K1–K6; every P/N/F oracle and every `CHK002-DC-*`; web/local paths; negative-effect counters; Linux/ext4/Fs tuple and optional OSS claim. Evidence under `verify/v0.4-chk002/**` records exact SHA/tree, commands/exits/counts, filesystem/device facts, storage identity/readback checksums, current/allocation snapshots and explicit non-claims.
