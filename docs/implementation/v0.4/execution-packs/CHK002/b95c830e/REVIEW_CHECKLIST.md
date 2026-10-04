# CHK002 review checklist — P1

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@b95c830e29323ba694485b10533413d23b142483`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

> Mechanically check this list only after Controller binding. Any unchecked authority/currentness item means `REVIEW_PASS` is forbidden.

## A. Authority / binding

- [ ] Exact Task Pack ref is `b418ca97edda627557426fefdc7db75162f69424:.../WAVE1-R1.md#chk002--workspace-save`, blob `75326dcf0122d5b562929100955a2c6c5771b6af`.
- [ ] CHK001 completion is `CHK001@855850e13cabdb495f1c6a4413bc6c6698ceb2d0` and its public contract is not modified by this task.
- [ ] ENV003 completion is bound to an exact 40-hex merge SHA; every `b95c830e29323ba694485b10533413d23b142483` token is gone.
- [ ] Exact `base_sha/base_tree` equal the live integration identity used to cut the task branch.
- [ ] Controller explicitly resolved Q1 READY-vs-SAVING; L3/Store SQL/CHK001 publication predicate are mutually consistent.
- [ ] S1 holder is CHK002; no concurrent S1 writer was ignored.
- [ ] Drift scan covers every MANIFEST material path and all local anchors were rechecked.

## B. Write-set / transport

- [ ] Diff contains only MANIFEST allowed-write-set paths.
- [ ] New modules/tests/L3 are Web writes; existing shared-file edits are Local writes.
- [ ] `store/schema.ts`, `store/sqlite.ts`, storage index and ENV003 shared files have **zero deleted lines**.
- [ ] `packages/contracts/**` unchanged unless a separately authorized Controller amendment exists (in which case this pack must be rebound).
- [ ] No edits to legacy Job gateway/runner semantics, root package manifests/lockfile, RES001/RES002/API002/WIR001.

## C. Tx1 / idempotency

- [ ] Same request key+same input returns the same durable op/result and dispatch/capture count does not increase (`CHK002-F3`).
- [ ] Same request key+different input conflicts before effects.
- [ ] Tx1 rechecks current tenant/generation/state-version/current live owner, no active operation and no live execution.
- [ ] Revision is reserved monotonically from durable authority; gaps allowed; node cannot choose it.
- [ ] Overlap is rejected (`CHK002-N4`) and RUNNING execution is rejected (`CHK002-N5`).

## D. Capture kernel K4/K5

- [ ] `CHK002-P1` covers nested dirs, binary/text, executable mode and relative/absolute/dangling symlink text on real Linux.
- [ ] `CHK002-P2` proves canonical manifest/hash stability for identical trees.
- [ ] FIFO/socket/device each makes whole capture fail `UNSUPPORTED_ENTRY` (`CHK002-N1`).
- [ ] Quota overflow is whole failure, never truncated success (`CHK002-N3`).
- [ ] Walker uses no-follow metadata and never opens symlink target.
- [ ] Root `st_dev` is captured; foreign-device directories are not traversed (`CHK002-N2`).
- [ ] Outside-root sentinel remains unchanged/not read.
- [ ] UID/GID, ACL/xattr, timestamps and hard-link identity are absent from canonical manifest semantics.
- [ ] Generated PAX is revalidated using existing CHK003 archive validator (capture safety scope per Q7), not a forked parser; default-scope restore/install validation is byte-identical to the merged CHK003 posture.

## E. Storage / K6

- [ ] Existing StorageBackend is wrapped, not duplicated; Fs/OSS backend semantics are not rewritten without a Controller stop/rebind.
- [ ] Object keys are internally derived from validated tenant/op/checkpoint identities; caller arbitrary key is rejected (`CHK002-DC-MN-key`).
- [ ] Successful put alone cannot create durable backing proof (`CHK002-DC-K6-put-return`).
- [ ] Head/readback size+SHA-256 exactly match descriptor expectations before Tx2.
- [ ] Storage wrapper has no current-pointer writer and no delete/GC authority.
- [ ] Signed URL/object existence never implies current (`CHK002-DC-K6-signed-url`, `...-object-ref`).

## F. Tx2 / K1/K2

- [ ] Tx2 rechecks `isCheckpointPublicationAuthorizationIntact(...)` inside the SQLite transaction.
- [ ] Checkpoint insert, current pointer move, SAVE terminalization/active-op clear and state-version/state transition are one transaction.
- [ ] No code path updates `current_checkpoint_id` outside this transaction.
- [ ] Descriptor revision equals the Tx1 reservation and is strictly greater than prior current (`CHK002-K2`).
- [ ] DB uniqueness prevents duplicate `(env_id, checkpoint_revision)` and duplicate published op.
- [ ] Stale generation/state-version/owner/op/current revision yields zero metadata mutation (`CHK002-N6`).
- [ ] Late completion cannot regress newer current (`CHK002-F4`).
- [ ] Kill after upload before Tx2 reopens with prior current and orphan-only bytes (`CHK002-F2`).

## G. K3 negative effects

- [ ] Save service/node strict dependencies reject release/provider/restore/GC hooks.
- [ ] Every non-success test records current before==after and allocation before==after.
- [ ] `RuntimeOwner.ended_at` unchanged for Save success and failure.
- [ ] allocator/provider release spies remain exactly 0 (`CHK002-K3`, `CHK002-F1`).
- [ ] No implicit recapture/release during restart/idempotency handling.

## H. §3c direct-construction coverage

- [ ] K1: `CHK002-DC-K1-object-only`, `-backing`, `-authorization`.
- [ ] K2: `CHK002-DC-K2-equal`, `-lower`, `-late`.
- [ ] K3: `CHK002-DC-K3-release-capability`.
- [ ] K4: `CHK002-DC-K4-fifo`, `-socket`, `-device`, `-unknown`.
- [ ] K5: `CHK002-DC-K5-symlink-escape`, `-foreign-device`, `-caller-root`.
- [ ] K6: `CHK002-DC-K6-object-ref`, `-put-return`, `-signed-url`.
- [ ] Must-not: `CHK002-DC-MN-restore`, `-gc`, `-key`, `-public-wire`.
- [ ] Each direct case enters through an exported constructor/schema/service/transaction boundary, not a helper-only assertion.

## I. Real environment / evidence

- [ ] Real Linux gate is explicit and actually enabled for codec fidelity PASS.
- [ ] Fs tuple gate enabled and backend identity recorded.
- [ ] If ext4 is claimed, `TMPDIR` is a private ext4 dir; WSL `/tmp` tmpfs was not substituted.
- [ ] Privileged device/mount fixtures use `RUNX_CHK002_WSL_ROOT=1`, are describe-owned and cleaned by that describe.
- [ ] Tests never use host networking and never restart shared services.
- [ ] If OSS tuple not run, evidence says `OSS_PRODUCTION_DURABILITY=NOT_CLAIMED`.
- [ ] Process-death F2 does not claim power-loss durability.
- [ ] Exact candidate SHA/tree, base, host/toolchain, commands/exits/counts, storage/device facts and `SHA256SUMS` are committed under `verify/v0.4-chk002/**` only after code SHA C.

## J. Scope stop checks

- [ ] No restore/install, historical fallback/rollback, GC automation, autosave/dirty tracking.
- [ ] No compute/allocation/provider release.
- [ ] No public API/CLI/RES composition.
- [ ] No generic Job wire inference.
- [ ] Any missing ENV003 extension seam or required S0/new-dependency change was routed to Controller instead of worked around.
