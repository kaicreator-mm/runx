# CHK003 implementation map — Checkpoint Restore — Refresh R2

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

Preparation origin: `version/v0.4.0@2ac9aa9ad593df35fea8a735ccd5fc8acf1547c9`, tree `c80f9ada8de9ec594cc156a0c78f3bef5822b38a`. Builder branch exists only after Controller binding: `task/v0.4-CHK003-checkpoint-restore`.

## 1. Live seams on the R2 preparation base

### `packages/contracts/src/checkpoint.ts` — CHK001 authority, read only

The accepted CHK001 completion is `CHK001@855850e13cabdb495f1c6a4413bc6c6698ceb2d0`. Live exported surfaces include:

- `CheckpointDescriptorSchema` / `CheckpointDescriptor` with pinned tenant, Environment, checkpoint revision, workspace contract version, runtime revision/platform/manifest digest and immutable archive/manifest refs + hashes/sizes;
- `CheckpointRestoreRequestSchema` / `CheckpointRestoreRequest` and `checkCheckpointRestoreCompatibility(...)`;
- `WorkspaceManifestSchema`, `WorkspaceManifestLimitsSchema`, `validateWorkspaceManifest(...)` and the opaque `ValidatedWorkspaceManifest` proof;
- `StagedRestoreValidation`, `canInstallStagedRestore(...)`, `StagedRestorePort`.

CHK003 consumes these; it does not redefine public checkpoint/workspace schemas or weaken their validation.

### `packages/node-agent/src/runner.ts` — NET001 S3 shared lane, local-only if bound

At `2ac9aa9...`, `JobRunnerOptions` contains `revisionLane` and `ociGated` (`runner.ts:49-82`). `executeOne` resolves the injected revision lane before the legacy gate; `executeRevisionBacked(...)` starts at `runner.ts:484` and owns NET001's revision-backed scratch/gated-OCI lifecycle. `runner.ts:510-539` validates workdir confinement, creates scratch, fetches source and calls `oci.prepare(... workspace: scratch)`.

This invalidates P1's description of runner as only the old generic Job path. CHK003 may not splice restore into the revision lane based on runtime/source wire shape. Any runner edit is S3 registration plumbing only after the Controller binds an explicit typed CHK003 command/registry.

### `packages/node-agent/src/main.ts` — NET001 S3 composition, local-only if bound

At `main.ts:206-233`, the current `new JobRunner(...)` composition block explicitly says `NET001 S3 (the composition point NET001 owns)`. The same comment states no `revisionLane` resolver is wired at this base and wire-shape inference is forbidden. This is the concrete S3 candidate slot replacing P1's anonymous placeholder.

### `packages/node-agent/src/index.ts` — shared export surface, local

At `index.ts:117-133`, the file ends with the `./oci-gated-runtime.ts` export block. CHK003's focused module export is additive immediately after that block. Whole-file Web replacement is forbidden by protocol §3b.

### `packages/node-agent/src/main.ts` storage precedent, read-only semantics

`createFsStorage(...)` implements the shared `StorageBackend` and production composition is elsewhere. CHK003 takes a narrower read-only dependency derived from this contract. It does not add `@ecf/storage`, edit package manifests or expose checkpoint mutation calls.

### RT003 read-only binding

Read-only PR #148 production reference head `f9379de39bcba8b5a4102a0413a4e4e158ef2b34` exposes:

- `RuntimeRevisionService.getRevision(principal, revisionId)` → `RuntimeRevisionRecord | undefined`;
- `RuntimeRevisionService.projectForEnvironment(principal, revisionId)` → immutable `RuntimeRef | undefined`;
- `RuntimeRevisionService.projectDescription(...)`;
- backing `Store.getRevision` through `packages/control-plane/src/store/sqlite.ts`.

The live PR head `737d31d13beb31173cf0bb00d810430bcfc0decb` is two commits ahead of the analysis reference only in tests/fixtures/evidence. Still, these are **not completion authority**. Controller marks each identifier `23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`-checked after merge.

There is no CHK003 Store write. `store/sqlite.ts`, `store/schema.ts` and `runtime-revisions.ts` are read-only material.

## 2. Web-owned new files

The Web Builder may create/replace only these new concern-owned files/directories:

| Path | Transport | Required shape |
|---|---|---|
| `packages/node-agent/src/checkpoint-restore.ts` or cohesive `checkpoint-restore/` split | `web` | strict exported constructor/factory + validator/inventory/extractor/verifier/installer/cleanup implementation |
| `packages/node-agent/test/checkpoint-restore.test.ts` | `web` | pure/portable boundary and failure tests including every direct-construction case |
| `packages/node-agent/test/checkpoint-restore-linux.test.ts` | `web` | `RUNX_CHK003_REAL_LINUX=1` WSL ext4 P/N/F tuple |
| `packages/node-agent/test/fixtures/chk003/` | `web` | generated/public-safe fixture builders only; no committed hostile payloads/secrets |
| `docs/implementation/v0.4/l3/CHK003_checkpoint-restore.md` | `web` | exact binding, interface/kernel/oracle/effect mapping |

Recommended internal/public-to-package signatures (names may be narrowed, not semantically widened):

```ts
export interface CheckpointRestoreReadPort {
  getBytes(key: string): Promise<Uint8Array | undefined>;
  head(key: string): Promise<{ size_bytes: number } | undefined>;
}

export interface CheckpointRestoreLimitAuthority {
  runtime: WorkspaceManifestLimits;
  policy: WorkspaceManifestLimits;
  worker: WorkspaceManifestLimits;
}

export interface CheckpointRestoreDeps {
  storage: CheckpointRestoreReadPort;
  resolveRuntimeRevision: (revisionId: string) => RuntimeRevisionRecord | undefined | Promise<RuntimeRevisionRecord | undefined>;
  limits: CheckpointRestoreLimitAuthority;
  stagingParent: string;
}

export interface CheckpointRestorer {
  restore(input: CheckpointRestoreRequest & { descriptor: CheckpointDescriptor; targetRoot: string }): Promise<CheckpointRestoreOutcome>;
}

export function createCheckpointRestorer(deps: CheckpointRestoreDeps): CheckpointRestorer;
```

The actual constructor must runtime-reject unknown effect capabilities/keys even if TypeScript structural typing could otherwise admit an object with extra members. In particular `put`, `delete`, READY callbacks, historical fallback selectors, shell hooks, follow-symlink flags and copy-fallback flags are forbidden.

The extractor must accept an opaque internal `ValidatedArchiveInventory`; the installer must accept an opaque staged-validation proof. Raw caller-created structures cannot reach either effect boundary.

## 3. Local shared-file edits — exact mechanical anchors

All local edits below are **additive only**. The local builder records `git diff --numstat` for each shared file and must show zero unrelated/deleted lines. No Web whole-file rewrite.

### A. `packages/node-agent/src/index.ts` — local, unconditional export after binding

**Anchor text:** final line of the existing NET001 block:

```ts
} from "./oci-gated-runtime.ts";
```

**Insert immediately after anchor:** one new export block only, for the exact public-to-package CHK003 factory/types actually implemented, e.g.:

```ts
export {
  createCheckpointRestorer,
  type CheckpointRestorer,
  type CheckpointRestoreDeps,
  type CheckpointRestoreReadPort,
  type CheckpointRestoreOutcome,
} from "./checkpoint-restore.ts";
```

No existing export is reordered/deleted. DDL: N/A. Transaction: N/A.

### B. `packages/node-agent/src/runner.ts` — local, **binding-gated** S3 registration only

Current anchors:

```ts
export interface JobRunnerOptions {
```

and, near the end of that interface:

```ts
  ociGated?: OciGatedLaneRuntime | null;
```

class field anchor:

```ts
  private readonly ociGated: OciGatedLaneRuntime | null;
```

constructor anchor:

```ts
    this.ociGated = opts.ociGated ?? null;
```

If and only if the Controller-bound current target contains an explicit typed CHK003 command/registry carried through this runner, local builder may add exactly one nullable restore port option/field/assignment adjacent to the anchors, e.g. `checkpointRestore?: CheckpointRestorePort | null`, `private readonly checkpointRestore...`, `this.checkpointRestore = opts.checkpointRestore ?? null`.

**Invocation anchor is intentionally not guessed on the preparation base.** There is no typed CHK003 message in current `JobAssignment`; `executeRevisionBacked(...)` is a NET001 Job lane and is not a restore signal. Controller must provide the exact typed dispatch discriminator + insertion anchor in the bound pack. Without it, runner edit is forbidden and binding returns `EXECUTION_PACK_INVALID`.

No change to status transitions, `executeRevisionBacked`, legacy gate, scratch cleanup, runtime cleanup, network monitor or generic Job admission. DDL: N/A. Transaction: N/A.

### C. `packages/node-agent/src/main.ts` — local, **binding-gated** S3 composition only

**Anchor text at current base:**

```ts
  const runner = new JobRunner(client, runtime, storage, accountant, config, {
    gate,
```

The NET001 block immediately following is retained byte-for-byte except additive CHK003 composition. If the bound runner/registry exposes an explicit `checkpointRestore` port, construct the restorer **before** this anchor from only the read-only storage projection, bound RT003 resolver, three limit sources and private staging parent, then add exactly one option line adjacent to `gate,`:

```ts
    checkpointRestore,
```

No environment variable may supply tenant/checkpoint/runtime identity or bypass limits; those are typed trusted-command facts. Do not infer from `ECF_GATED_OCI_HOLDER_IMAGE`. If no typed composition exists, do not edit `main.ts`; return `EXECUTION_PACK_INVALID`.

No HostNetworkProvisioner/GateRuntime/OciGatedRuntime behavior is modified. DDL: N/A. Transaction: N/A.

### D. Store/schema shared files — explicitly not writable

`packages/control-plane/src/store/sqlite.ts` and `store/schema.ts` are examples in protocol §3b but **not** CHK003 local writes. DDL shape: **none**. Transaction shape: **none**. CHK003 performs no metadata mutation and may not introduce a Store table/migration/transaction. RT003 lookup is consumed read-only.

## 4. Core restore implementation order

1. Parse strict CHK001 restore request/descriptor and current-reference compatibility.
2. Resolve exact RT003 record/projection and compare immutable revision/platform/manifest facts.
3. Parse three limit authorities and compute componentwise minimum.
4. Validate target/staging parent lexical containment and same-filesystem setup.
5. Fetch archive/manifest bytes through `CheckpointRestoreReadPort`; verify descriptor sizes/hashes.
6. Inventory entire archive with **zero extracted-tree writes**; validate path/kind/duplicate/symlink ancestry/quota and exact manifest correspondence; mint opaque `ValidatedArchiveInventory` only on success.
7. Extract from proof: directories/files first, symlinks last, no-follow operations, ordinary POSIX modes.
8. Re-walk staging without following symlinks; verify exact manifest equivalence; mint staged validation proof.
9. Installer checks same filesystem and CHK001 install permission, then one atomic rename. No copy fallback.
10. Idempotent cleanup in every pre-commit failure path.

## 5. §3c direct-boundary enforcement map

| Rule | Enforcement surface | Mandatory direct-construction negative |
|---|---|---|
| K1 verify-before-extract | extractor requires opaque validated-inventory proof | raw/forged inventory rejected; write counter 0 |
| K2 exact tree before install | installer requires staged-validation proof | mismatched/unverified staging rejected; rename 0 |
| K3 confinement/no symlink traversal | strict path/root constructor + no-follow fs layer | absolute/`..`/symlink-ancestor roots/members rejected pre-write |
| K4 target/checkpoint immutable on failure | read-only storage port + single atomic commit + strict deps constructor | object with put/delete/READY/fallback effect hooks rejected |
| K5 typed sanitized failures | closed outcome discriminator/result constructor | unknown discriminator rejected; credential/signed URL sanitized |
| no historical restore | strict request/deps keys | `fallback_to_previous` / historical selector rejected |
| no READY | strict deps keys/no lifecycle writer | READY callback/state writer rejected |
| no copy fallback | installer has rename-only commit primitive | copy fallback option rejected/different-device path never copies |
| no wire inference | explicit typed S3 discriminator only | ordinary JobAssignment causes restore invocation count 0 |

A happy-path fixture through a helper alone does not satisfy any row.

## 6. Real Linux fixture lifecycle

`checkpoint-restore-linux.test.ts` runs only with `RUNX_CHK003_REAL_LINUX=1` on Linux and asserts the fixture root filesystem is ext4 (or records BLOCKED if the dispatched tuple is not WSL Ubuntu ext4). Every `describe` owns one `mkdtemp` root containing archive source, transport bytes, staging parent, target parent and outside-root sentinel; its own teardown removes the root. No mutable fixture is reused across describes.

N7 special-member generation may run under a separately dispatched `wsl -u root` process with `RUNX_CHK003_WSL_ROOT=1`. The generated archive remains inside the describe-owned temp root. No Windows skip.

CHK003 does not need Docker or registry. If a harness incidentally starts a nested daemon, it must never use host networking; bind an isolated bridge/loopback port, record its identity and tear it down in the owning fixture lifecycle. No Docker/registry PASS is attributed to CHK003.

## 7. L3 and evidence

`docs/implementation/v0.4/l3/CHK003_checkpoint-restore.md` maps: exact CHK001/RT003 identities; S3 typed caller/registry; all three limit authorities; K1–K5; every P/N/F oracle; every §3c direct-construction case; web/local write split; negative-effect counters; real-host tuple and non-claims.

Final exact-SHA evidence is local-validator-owned under `verify/v0.4-chk003/`. It records host/distro/kernel/ext4, Node/pnpm, code SHA/tree, storage backend, commands/results, `stat.dev` same-filesystem proof and public-safe checksums.

## 8. Hard exclusions

No READY transition; no Resume orchestration; no allocation/provider effects; no historical/rollback/fork restore; no checkpoint deletion/repair; no Save/publication edits; no generic storage edits; no Store/schema/DDL/transaction changes; no package/lockfile/toolchain edits; no generic Job runner rewrite; no RT003 implementation edit; no cross-filesystem copy fallback; no symlink-following; no extraction before complete inventory validation; no generic Job wire inference; no Docker/registry/OSS/power-loss claim without exact separately-authorized evidence.
