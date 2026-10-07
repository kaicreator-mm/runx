# L3 — CHK001 Checkpoint Contract

## Identity and authority

- Task: `CHK001` / Issue #114.
- Contract: `CHK001_CONTRACT_VERSION = 0.4.0-chk001-r1`.
- Workspace: `WORKSPACE_CONTRACT_VERSION = 0.4.0-workspace-r1`, root exactly `/workspace`.
- Bound predecessors: RT001 `72c404c2964a9c2ca486caaf80948fe81a51cfa4`; ENV001 `2e2720caeb6832b0292382dbb2b94709490afd0c`.
- Runtime identity/digest semantics remain RT001-owned. Environment lifecycle, owner, operation, generation/state-version and idle truth remain ENV001-owned. CHK001 only consumes them.
- This L3 describes pure contract code only. CHK002 owns capture/storage implementation; CHK003 owns staged restore implementation; INT001 assembles; VAL001 validates release behavior.

## Interface/version inventory

`packages/contracts/src/checkpoint.ts` exports:

- Workspace schemas/types: `WorkspaceManifestEntrySchema`, `WorkspaceManifestSchema`, limits, `validateWorkspaceManifest`, canonical JSON and SHA-256 identity.
- Immutable checkpoint identity: `CheckpointDescriptorSchema` with tenant/Environment membership, monotonic checkpoint revision, workspace version, pinned RT001 revision/platform/manifest digest, archive+manifest integrity/size and immutable object refs, producing ENV001 op/owner/generation/state-version and commit timestamp.
- Publication contract: `DurableCheckpointBackingSchema`, `CheckpointPublicationAttemptSchema`, `decideCheckpointPublication`, `resolveCheckpointSaveIdempotency`.
- Restore contract: `CurrentCheckpointRefSchema`, `CheckpointRestoreRequestSchema`, `RestoreBackingObservationSchema`, `checkCheckpointRestoreCompatibility`, staged validation and `canInstallStagedRestore`.
- Dependency-inversion ports only for capture/backing/publication/staged restore. There is no implementation I/O in CHK001.

## Fidelity matrix

| State | CHK001 fidelity |
|---|---|
| `/workspace` relative tree | Preserved through canonical path + entry kind |
| regular file bytes | Represented by exact size + SHA-256 identity; no text normalization |
| ordinary POSIX permission/executable bits | Represented for directory/regular-file entries as `0..0777` |
| symlink target | Preserved as opaque text; never dereferenced by CHK001 |
| directory / regular file / symlink | Supported |
| socket / device / FIFO / other special kind | Whole manifest rejected |
| UID/GID, ACL, xattr, timestamps | Explicitly excluded |
| hard-link identity | Explicitly excluded |
| outside-root state / rootfs / foreign mounts | Explicitly excluded |
| process or memory state | Explicitly excluded |

Canonical member paths are already-relative POSIX paths. Absolute/drive/backslash forms, `..`, empty segments and `.` segments are rejected rather than normalized. This avoids a second semantic pathname after validation. Equivalent valid entry order is canonicalized by lexical path sort before `stableStringify` + `sha256Hex`.

## Manifest bounds and failure semantics

`validateWorkspaceManifest` fails closed before identity production. Typed failures distinguish unsupported workspace version, unsupported entry kind, unsafe path, duplicate path, descendant below a symlink ancestor, entry-count overflow, per-file size overflow and total-file-byte overflow. No failure has a partial/truncated-success representation.

Source seeding is a strict `{ manifest }` wrapper over the same rules. Hook/ENTRYPOINT fields are not in the schema and therefore fail closed.

## Checkpoint descriptor immutability

| Field group | Immutable fact |
|---|---|
| membership | `checkpoint_id`, `tenant`, `env_id`, `checkpoint_revision` |
| workspace | exact CHK001 workspace contract version |
| runtime | RT001 `revision_id`, platform and immutable manifest digest |
| archive | SHA-256, exact size, immutable object key/version reference |
| manifest | canonical SHA-256, exact size, entry count, immutable object key/version reference |
| producer fence | ENV001 `op_id`, `owner_id`, `generation`, `state_version` |
| commit | ISO commit timestamp |

All descriptor/object-ref schemas are strict. Signed URLs, credentials and transient transport fields are not representable as persisted descriptor identity.

## Publication ordering/currentness matrix

`decideCheckpointPublication` is pure authorization for the later CHK002/Store transaction. It authorizes descriptor insertion + current-pointer advancement only when all facts are true:

1. tenant and `env_id` still match;
2. ENV001 state is current `READY`;
3. generation and `state_version` equal the reserved attempt;
4. current live owner matches and has not ended;
5. active operation is the pinned SAVE operation, still ADMITTED/RUNNING, with the same owner/generation/state-version fence;
6. ENV001 idle facts prove owned descendants/container reaped and gate teardown;
7. backing is positively object-present + put-complete + readback-complete and archive hash/size + manifest hash match;
8. reserved checkpoint revision is strictly greater than the current published revision. Gaps are allowed.

The predicate never treats object presence as currentness. A crash after object creation but before the metadata commit leaves the prior pointer authoritative. Same idempotency key + same immutable input observes the existing save operation; it does not authorize recapture.

## Restore compatibility/failure matrix

Restore pins one `current_ref` and checks in order: reference present, descriptor present, checkpoint id, tenant, Environment, exact revision, workspace version, RT001 revision, platform, runtime manifest digest, backing availability, archive hash, manifest hash and sizes. Distinct failures are returned for absent current, missing descriptor and missing backing rather than conflated.

After compatibility succeeds, `canInstallStagedRestore` still requires complete private staging, safe layout, manifest recheck and same-filesystem install capability. It returns install permission only. CHK001 exports no Environment READY transition; readiness remains ENV001 authority after owner/image/enforcer/currentness verification.

## Frozen TEST_MATRIX mapping

| case_key | code/test proof |
|---|---|
| `positive:nested-tree` | canonical lexical entry order gives deterministic identity |
| `positive:text-binary` | file size/hash identity has no text encoding field |
| `positive:executable-mode` | ordinary mode including executable bits represented |
| `positive:symlink-target` | opaque target accepted without dereference |
| `positive:compatible-current-descriptor` | exact restore request/descriptor/backing compatible |
| `positive:publication-commit` | all durable/current fences authorize publication |
| `negative:special-entry` | unsupported kind typed rejection |
| `negative:absolute-path` | absolute/drive/backslash forms reject |
| `negative:parent-traversal` | `..` segment rejects without normalization |
| `negative:duplicate-path` | duplicate member rejects complete manifest |
| `negative:link-ancestor-write` | descendant beneath symlink rejects regardless of entry order |
| `negative:wrong-tenant` | restore rejects tenant mismatch |
| `negative:wrong-environment` | restore rejects Environment mismatch |
| `negative:wrong-revision` | pinned checkpoint revision mismatch rejects |
| `negative:wrong-platform` | runtime platform mismatch rejects |
| `negative:unsupported-workspace-version` | unsupported manifest version rejects |
| `negative:corrupt-archive` | archive hash mismatch rejects |
| `negative:corrupt-manifest` | canonical manifest hash mismatch rejects |
| `negative:size-mismatch` | exact backing size mismatch rejects |
| `negative:quota-overflow` | entry/file/total bounds fail closed |
| `negative:rejected-descriptor-no-install` | incompatible restore cannot authorize install |
| `negative:outside-root` | traversal sentinel cannot be represented |
| `failure:failed-upload-keeps-c1` | incomplete put denies publication |
| `failure:crash-before-pointer-keeps-c1` | object presence without verified completion denies publication |
| `failure:stale-cas-keeps-c1` | changed state-version denies publication |
| `failure:response-loss-same-key-same-op` | same key/input observes existing durable operation |
| `failure:revision-never-regresses` | `<= current` denied; gaps above current accepted |
| `failure:no-pointer-before-durable-backing` | hash/readback mismatch denies publication |
| `failure:partial-restore-no-install-or-ready` | incomplete private staging cannot install; no READY authority exists |

Additional FAILURE_MATRIX checks cover strict signed-URL exclusion, distinct absent/missing restore failures and strict source-seed no-hook semantics. Process-only failures (pack drift, unavailable gates, required upstream edits/new dependency, or need for tar/object/SQLite/filesystem implementation) remain protocol stop conditions rather than unit-testable CHK001 product behavior.

## Validation and non-claims

The Web Builder does not run or claim local gates. The separately dispatched Local Validator must run the bound pack commands on exact code commit C and, if they pass, add only `verify/v0.4-chk001/**` evidence in E.

Even when pure tests pass, they do **not** prove real PAX/tar fidelity, Linux symlink/mode behavior, object-store durability, SQLite crash/power-loss semantics, filesystem staged replacement or Environment READY. Those proofs remain with CHK002/CHK003/integration/validation owners.
