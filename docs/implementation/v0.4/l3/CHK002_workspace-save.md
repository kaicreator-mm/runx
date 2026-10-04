# CHK002 — Workspace Save L3

Status: implementation design for builder dispatch `v0.4-CHK002-B1`  
Authority: bound Execution Pack `v0.4-CHK002-b95c830e-E1` (`docs/implementation/v0.4/execution-packs/CHK002/b95c830e/`); frozen WAVE1-R1 Task Pack §CHK002; CONTROLLER_ADJUDICATION 5968866987 (Q1)  
Base: `b95c830e29323ba694485b10533413d23b142483` (ENV003 merge); branch start `1bfe19131f82c658f8685bcbf0e4b02439c2e962`

## 1. Boundary

CHK002 adds exactly one durable capability: publishing an immutable Workspace checkpoint for an Environment that owns a live runtime owner. It introduces the node capture codec, an op-scoped immutable object transport over the existing `StorageBackend`, a focused control-plane Save service, the `checkpoints` Store fragment, and additive ENV003 registry/runner handler seams. It introduces no restore/install (CHK003 owns), no release path (RES001/RES002 own), no public API/CLI/RES composition (API002/WIR001 own), no autosave/dirty tracking/retention/GC, and no second Job-style wire.

## 2. Q1 — bound Save state predicate (CONTROLLER_ADJUDICATION 5968866987)

- Tx1 (`SqliteStore.claimCheckpointSave`) moves the Environment `READY → SAVING` inside the claim transaction (CAS `WHERE state='READY' AND active_operation_id IS NULL`), reserves `next_checkpoint_revision`, inserts one `SAVE` operation whose completion fence is the post-claim `state_version + 1`, and binds the op token/checkpoint identity server-side. The Save service wraps every fallible post-commit step (allocation admission, order validation, registry currentness) in the fenced `failCheckpointSave` compensation using the exact post-claim Tx1 fence — a failure terminalizes the op and restores READY, so no stranded non-terminal SAVING exists and a retry observes the same op (R2 P1-03 #198).
- Tx2 (`SqliteStore.publishCheckpoint`) recomputes `decideCheckpointPublication` **inside** the metadata transaction against fresh durable facts. The CHK001 predicate now requires `environment.state === "SAVING"` with `operation.kind === "SAVE"`; the denial code is `environment_not_saving`. This is the single authorized CHK001 contract edit (two lines: the enum entry and the predicate; the CHK001 fixture line plus three direct negatives in `packages/contracts/test/checkpoint.test.ts`).
- Publication commits `SAVING → READY` with `current_checkpoint_id` set, the op terminalized and the active-op slot cleared, and `state_version + 1` — all in one transaction.
- Release-internal save (`RELEASING + RELEASE` token) is **not** enabled; RES001 owns that extension.

## 3. Exact ENV003 handler seams (b95c830 identifiers, re-verified)

| side | symbol | behavior |
|---|---|---|
| registry | `EnvironmentAgentRegistry.registerCheckpointSaveCaptureHandler(handler)` | one-time node-delivery handler registration |
| registry | `EnvironmentAgentRegistry.queueCheckpointSaveCapture({fence, allocation, order})` | validates `environmentMatchesFence` + `SAVING` + active SAVE op + `currentAllocation` equality, then mints the single typed command per op id (same immutable input ⇒ same command; different input ⇒ conflict) |
| registry | `EnvironmentAgentRegistry.dispatchCheckpointSaveCapture(raw)` | delivers only registry-minted commands through the registered handler |
| runner | `EnvironmentRunner.registerCheckpointSaveCaptureHandler({capture?, put})` | strict deps (only `capture`/`put`); rejects any release/restore/GC capability key |
| runner | `EnvironmentRunner.handleCheckpointSaveCapture(raw)` | validates `CheckpointSaveCaptureCommandSchema`, incarnation fence, true quiescence (`busy` false), resolves the owner Workspace Root internally via `ownerWorkspacePath` + `assertWorkspaceRootCurrent`, captures, puts under the server-owned op prefix, verifies prefix binding and backing/capture hash agreement |

The S0 Environment command/result wire (`environment-command.ts`) is untouched. The command carries only server-owned identities (`tenant/env/generation/owner/incarnation/op/token/checkpoint/revision/allocation`), the op-scoped storage reference and bounds — never a workspace root path, raw caller key, shell hook or release callback.

## 4. Storage transport (`packages/storage/src/checkpoints.ts`)

`CheckpointObjectTransport` wraps an existing `StorageBackend` (Fs/OSS/Mem unchanged). Keys are derived internally: `checkpoints/tenants/<tenant>/ops/<op-id>/<checkpoint-id>/{archive.pax,manifest.json}`; identity components are validated against a bounded charset. Every completed put is verified by `head` + `getBytes` readback with exact size + SHA-256 before `DurableCheckpointBacking` facts are returned; any mismatch throws (no partial proof escapes). The transport exposes no delete/GC/list/signed-URL surface. Control-plane `checkpointSaveStoragePrefix()` derives the shape-identical server-side prefix (structural authority only — control-plane does not depend on `@ecf/storage`).

## 5. Capture codec (`packages/node-agent/src/checkpoint-capture.ts`)

`createCheckpointCapture({limits?})` is the strict constructor (rejects any other capability key). `capture(boundOwnerRoot, limits?)`:

1. `lstat` root; remember root `st_dev`;
2. recursive `readdir` sorted + `lstat` per child (no-follow);
3. directory: same-`st_dev` ⇒ record + descend; foreign `st_dev` ⇒ excluded, never traversed;
4. symlink: `readlink` text only (relative/absolute/dangling all representable; never dereferenced);
5. regular file: same-`st_dev` fence against the root device BEFORE any open/read (foreign ⇒ excluded exactly like a foreign mount, never read or captured; R2 P1-02 #198); then bounded read with size-change detection, SHA-256;
6. FIFO/socket/device/unknown ⇒ whole capture `UNSUPPORTED_ENTRY` with sanitized relative evidence;
7. full manifest through CHK001 `validateWorkspaceManifest` (quota overflow ⇒ `QUOTA_EXCEEDED`, whole failure);
8. deterministic bounded PAX encode (`encodeCheckpointArchiveWithFiles`): canonical path order, ustar+PAX records, modes preserved, uid/gid/xattr/mtime/hardlink identity excluded;
9. self-check the generated archive through the existing CHK003 `validateCheckpointArchive` in the capture safety scope (CONTROLLER_ADJUDICATION Q7: symlink target text is opaque here; install-safety is deferred to CHK003 restore time, all other rules byte-identical). The safety scope is bound into the returned proof's private state; only an install-scope proof authorizes `extractValidatedCheckpointArchive`, which refuses any non-install proof before any filesystem effect (R2 P1-01 #198);
10. only then mint `CAPTURED` with validated manifest, canonical bytes, archive bytes, hashes/sizes, root device and excluded foreign paths.

## 6. Store fragment (S1, additive, zero deleted lines)

`checkpoints` table (anchor: before the Woodpecker lease-extras comment): immutable published descriptor rows — `checkpoint_id` PK, tenant/env/revision/descriptor_json/op_id UNIQUE/owner/generation/committed_at, `CHECK (checkpoint_revision >= 1)`, `CHECK (generation >= 1)`, `UNIQUE (env_id, checkpoint_revision)`. Indexes after `idx_environment_exec_history`. `Store` gains `claimCheckpointSave` / `publishCheckpoint` / `failCheckpointSave` / `getCheckpoint`; implementations sit immediately before `listNonTerminalEnvironmentOperations` inside `environmentImmediate` transactions.

## 7. Kernels and enforcement surfaces

| kernel | enforcement surface |
|---|---|
| K1 atomic current publication | only `publishCheckpoint` writes `current_checkpoint_id`, and only together with checkpoint insert + op terminalization + `state_version+1` in one transaction; decision + `isCheckpointPublicationAuthorizationIntact` recheck inside the transaction |
| K2 monotonic current | Tx1 reserves from `next_checkpoint_revision` (gaps valid); Tx2 verifies prior-current revision equals the attempt's `current_published_revision`, `next_checkpoint_revision > reserved_revision`, and `decideCheckpointPublication` rejects `reserved <= current`; `UNIQUE (env_id, checkpoint_revision)` + `op_id UNIQUE` are DB-level backstops |
| K3 failure retains allocation/current | Save service/runner strict constructors admit no release/terminate/provider/restore/GC hook; no CHK002 code path touches allocation rows or owner `ended_at`; failures keep current pointer, and the dedicated `failCheckpointSave` restores READY idle only |
| K4 supported capture set only | walk rejects FIFO/socket/device/unknown as whole-capture failure before any manifest identity exists; `sanitizeOutcome` can never produce a success proof for a non-CAPTURED result |
| K5 no symlink follow / no mount crossing | lstat-only walker; link text recorded opaque; every traversed directory and regular file compared to root `st_dev` before descend/open (foreign directories and files excluded, never traversed/read); the command schema has no root field and the runner resolves the root internally from the ENV003-bound owner facts |
| K6 bytes are not authority | transport returns verified backing facts only and has no pointer writer; put return alone proves nothing (readback enforced); signed URL never consulted; only the control-plane Tx2 publishes after fenced authorization |

## 8. Test coverage table (oracles → tests)

### Contracts (Q1)

| id | test (`packages/contracts/test/checkpoint.test.ts`) |
|---|---|
| Q1 fixture | `makeEnvironment` default `state: "SAVING"` (one replaced line, authorized) |
| READY+SAVE denied | `[negative:ready-not-saving]` |
| CREATING/RELEASING/RESUMING/DELETING denied | `[negative:other-transitional-states]` |
| SAVING + non-SAVE op denied | `[negative:saving-non-save-op]` (`operation_not_save`) |

### Codec / storage / seam / publication

| oracle | test | file |
|---|---|---|
| P1 | `CHK002-P1: nested dirs, text/binary bytes, executable mode, relative/absolute/dangling symlinks` (real Linux) | node-agent `checkpoint-capture.test.ts` |
| P2 | `CHK002-P2: identical trees captured twice are byte-identical…` + host-safe variant | node-agent |
| N1 | `CHK002-N1: a FIFO fails the whole capture…`, `…/DC-K4-socket`, root-suite `…/DC-K4-device` | node-agent |
| N2 | `CHK002-N2: an outside-root sentinel is never captured or modified`; root-suite `…foreign-device` | node-agent |
| N3 | `CHK002-N3: entry-count…`, `…single-file quota…`, `…total-byte and entry quotas fail whole on real Linux` + host-safe variants | node-agent |
| P3 | `CHK002-P3 (C1)` / `CHK002-P3 (C2)` | control-plane `checkpoint-save.test.ts` |
| N4 | `CHK002-N4: a second Save while a Save op is active…` + registry single-command seam test | control-plane |
| N5 | `CHK002-N5: Save while an execution is not terminal…` | control-plane |
| N6 | `CHK002-DC-K2-late / CHK002-N6: stale completion…` | control-plane |
| F1 | `CHK002-F1: non-durable backing keeps C1/current and allocation…` | control-plane |
| F2 | `reopen sees the prior current and a non-terminal op…` (file-backed reopen + on-disk orphan bytes, no implicit publish, Tx2 converges after reopen) | control-plane |
| F3 | `CHK002-F3: same request key + input observes the same durable op…`, `service.claim mints exactly one capture command across response-loss retries`, storage observe test | control-plane |
| F4 | `CHK002-F4: a late C1 completion after C2 is current cannot regress current` | control-plane |
| STALE-FENCE | `CHK002-STALE-FENCE: a command bound to another incarnation is refused`, `a put escaping the server-owned op prefix…` | node-agent |
| NOT-QUIESCENT | `CHK002-NOT-QUIESCENT: capture is unreachable while an owner poll is in flight` (then captures when quiescent) | node-agent |

### Direct-construction (§3c) — every case enters an exported constructor/schema/service/transaction

| DC id | test |
|---|---|
| K1-object-only | `CHK002-DC-K1-object-only: object facts alone (backing mismatching the attempt) publish nothing` |
| K1-backing | `CHK002-DC-K1-backing: incomplete readback facts deny publication…` |
| K1-authorization | `CHK002-DC-K1-authorization: an attempt forged against different archive facts is rejected` |
| K2-equal / K2-lower | `CHK002-DC-K2-equal/lower: non-increasing revisions are denied with zero mutation` (equal = current revision 2; lower = revision 1) |
| K2-late | `CHK002-DC-K2-late / CHK002-N6` |
| K3-release-capability | `CHK002-DC-K3-release-capability / …MN-restore / …MN-gc: effect hooks are rejected and never invoked` (release/terminate/restore/install/gc/collect/providerRelease spies stay at 0) |
| K4-fifo | `CHK002-N1: a FIFO fails the whole capture…` (real Linux `mkfifo`) |
| K4-socket | `CHK002-N1/DC-K4-socket: a unix socket member fails the whole capture` (real Linux `node:net` listener) |
| K4-device | root-suite `CHK002-N1/DC-K4-device: a character device fails the whole capture` (root `mknod`) |
| K4-unknown | `CHK002-DC-K4-unknown: an unlisted capture-result kind can never yield a success proof` |
| K5-symlink-escape | `CHK002-DC-K5-symlink-escape: dangling/escaping link text is recorded and the target is never read` |
| K5-foreign-device | root-suite `CHK002-N2/DC-K5-foreign-device: a foreign mount is excluded and never traversed` (root bind mount; asserts differing `st_dev`, no traversal, sentinel subtree absent) |
| K5-caller-root | node-agent `CHK002-DC-K5-caller-root: the command can never carry an alternate workspace root` + control-plane `…rejects alternate roots and raw keys` (schema-level `workspace_root`/`root` rejected) + capture constructor `workspaceRoot` key rejected |
| K6-object-ref | `CHK002-DC-K6-object-ref: verified object refs in hand without Tx2 mutate zero metadata` + storage `exposes no delete/GC authority…` |
| K6-put-return | storage `CHK002-DC-K6-put-return` (missing readback ⇒ no proof; tampered readback ⇒ not durable) |
| K6-signed-url | storage `CHK002-DC-K6-signed-url: signing is never consulted and no URL enters the facts` |
| MN-restore / MN-gc | control-plane service-deps rejection test (hooks listed above) + node-agent runner strict registration test |
| MN-key | storage `CHK002-DC-MN-key: caller-supplied keys/prefixes are rejected…` |
| MN-public-wire | control-plane `CHK002-DC-MN-public-wire: the Save module exports no RES/API/WIR/CLI composition surface` (exact runtime export list) |

### Negative-effect counters

Every pre-Tx2 failure test asserts current/allocation unchanged; F1 additionally asserts the allocation stays `live` with `release_outcome` null; the service-deps test asserts all release/provider/restore/GC spies stay uncalled (0). Save success and failure never touch `RuntimeOwner.ended_at` (owner row untouched by all CHK002 Store primitives).

## 9. Web/local write paths

| path | transport | change |
|---|---|---|
| `packages/contracts/src/checkpoint.ts` | Q1 authorized edit | 2 replaced lines (enum + predicate) |
| `packages/contracts/test/checkpoint.test.ts` | Q1 authorized edit | fixture line + 3 negatives |
| `packages/node-agent/src/checkpoint-capture.ts` | web | new |
| `packages/node-agent/test/checkpoint-capture.test.ts` | web | new |
| `packages/storage/src/checkpoints.ts` | web | new |
| `packages/storage/test/checkpoints.test.ts` | web | new |
| `packages/control-plane/src/checkpoint-save.ts` | web | new |
| `packages/control-plane/test/checkpoint-save.test.ts` | web | new |
| `docs/implementation/v0.4/l3/CHK002_workspace-save.md` | web | new (this file) |
| `packages/control-plane/src/store/schema.ts` | local S1 | additive block at bound anchors, 0 deleted |
| `packages/control-plane/src/store/sqlite.ts` | local S1 | additive declarations + Tx1/Tx2/fail/get before bound anchor, 0 deleted |
| `packages/storage/src/index.ts` | local | additive exports, 0 deleted |
| `packages/control-plane/src/environment-agent-registry.ts` | local | additive handler/mint/dispatch seam, 0 deleted |
| `packages/node-agent/src/environment-runner.ts` | local | additive registration + handler, 0 deleted |
| `verify/v0.4-chk002/**` | evidence only | after code SHA C |

`packages/node-agent/test/fixtures/chk002/**` is intentionally unused: every fixture (including privileged device/mount fixtures) is generated and removed at runtime by its owning describe, per the pack's fixture rules.

## 10. Real environment tuple and non-claims

Required tuple: real Linux (`RUNX_CHK002_REAL_LINUX=1`) + Fs storage (`RUNX_CHK002_FS_STORAGE=1`); ext4 fidelity (`RUNX_CHK002_EXT4=1`) requires a private ext4 `TMPDIR` (probe `stat -f -c %T`), never WSL `/tmp` tmpfs; root-only device/mount fixtures additionally require `RUNX_CHK002_WSL_ROOT=1` and are describe-owned/cleaned. No host networking; shared services are never restarted.

Non-claims (explicit): Fs evidence is development durability only — no power-loss durability claim from process-death/reopen evidence; `OSS_PRODUCTION_DURABILITY=NOT_CLAIMED` unless the separately gated `RUNX_CHK002_OSS=1` tuple runs on the exact candidate SHA. Evidence lands under `verify/v0.4-chk002/<run-id>/` only after code SHA C, with raw `.txt` logs, `host.txt` (`tested_sha=C` + tree) and `SHA256SUMS` over repository-relative evidence paths.
