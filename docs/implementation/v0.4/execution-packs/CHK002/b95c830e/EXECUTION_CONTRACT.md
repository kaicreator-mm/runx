# CHK002 execution contract — Workspace Save — analysis pack

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@b95c830e29323ba694485b10533413d23b142483`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

> **DRAFT / NOT EXECUTABLE.** Analysis dispatch `v0.4-CHK002-P1` produced this pack from `version/v0.4.0@31cdf272737c604a31ca62eb5549483b4a41cae2` (tree `37dc9c47be29988faf78a6561f48c1146d0089ed`). ENV003 is not merged. The Controller must bind ENV003, resolve the authority questions below, drift-scan/re-review, and replace every `b95c830e29323ba694485b10533413d23b142483` token before Builder READY.

Authority is W1-R1 §CHK002 at `b418ca97edda627557426fefdc7db75162f69424:docs/implementation/v0.4/task-packs/WAVE1-R1.md` (blob `75326dcf0122d5b562929100955a2c6c5771b6af`), plus the frozen PRD/L2/DAG and ADS revision referenced there. CHK001 completion is `CHK001@855850e13cabdb495f1c6a4413bc6c6698ceb2d0`.

## 1. Required end state after Controller binding

1. A Save request is a durable Environment operation, never a generic Job. It is admitted only for the authorized tenant/current live owner, with no live execution and no other active operation; the request key is immutable/idempotent and retry observes the same operation/result rather than recapturing.
2. Tx1 owns revision reservation and Save currentness. It reserves one strictly monotonic checkpoint revision (gaps allowed), binds the current owner/generation/state-version/op token and closes further execution admission. The exact durable Environment-state predicate/transition is a Controller binding decision because the frozen CHK001 publication predicate currently requires `READY` while W1-R1 §CHK002 says Tx1 enters `SAVING`; see Q1.
3. The ENV003 node owner verifies the complete fence (Environment, generation, owner, agent incarnation, allocation ref, operation identity), closes command admission for that owner, and proves ENV003 true quiescence before any capture read. Exact registry/runner symbols are `b95c830e29323ba694485b10533413d23b142483`.
4. Capture walks only the owner Workspace Root using `lstat`/no-follow semantics. It does not cross the root device boundary. Directory, regular file and symlink are the only successful entry kinds. Symlink text is opaque (relative, absolute and dangling are all representable without dereference). Socket/FIFO/device or quota overflow fails the whole capture before durable publication.
5. Capture emits a CHK001-valid canonical manifest and a bounded PAX archive with deterministic member ordering. UID/GID, ACL/xattr, timestamps and hard-link identity are excluded. The generated archive is validated through the existing CHK003 archive/manifest validator — the single parser, invoked in capture safety scope per Q7 — rather than creating a second tar-safety interpretation.
6. Storage uses a new CHK002 transport wrapper over the existing `StorageBackend`. It creates op-scoped tenant keys itself, performs completed immutable puts, then verifies archive+manifest size/hash by `head/getBytes`. Object presence, a successful `put()` return, or a signed URL alone never implies currentness or durability.
7. Tx2 is one SQLite metadata transaction: validate the intact CHK001 publication authorization and current fence; insert exactly one immutable Checkpoint descriptor; advance `environments.current_checkpoint_id`; finish the SAVE operation; and increment state version atomically. Any stale CAS/late completion mutates none of those facts. Uploaded bytes remain a non-authoritative orphan and CHK002 never GC/deletes them.
8. Save success/failure never releases compute, never ends the RuntimeOwner and never invokes allocator/provider release. Current checkpoint and allocation stay unchanged on every pre-Tx2 failure.
9. Fs is the required development storage tuple with an explicit no-power-loss claim. A production transport/durability claim requires the separately gated real OSS tuple on the exact candidate SHA.

## 2. Binding blocker Q1 — READY versus SAVING

Current CHK001 `decideCheckpointPublication(...)` rejects unless `environment.state === "READY"`. W1-R1 §CHK002 says Tx1 moves the Environment to `SAVING`, and the current ENV002 schema supports `SAVING`. Those authorities cannot both be implemented literally at Tx2. This draft does **not** choose one silently.

Recommended decision: Controller must resolve this before binding, by an explicit frozen-authority amendment/interpretation that leaves one canonical state predicate for Tx1+Tx2. Builder must not weaken CHK001, cast around it, or publish from a state the bound authority rejects. Until resolved, the pack remains `PACK_DRAFT / WAITING_DEPENDENCY` even after ENV003 code exists.

## 3. Semantic kernels and enforcement surfaces

- **CHK002-K1 — atomic current publication.** `current(env)` may change only in the Store Tx2 transaction together with insertion of the exact immutable descriptor, completion of the active SAVE operation and a verified durable backing authorization. Exported Save service never exposes a pointer-only write. Direct cases: `CHK002-DC-K1-object-only`, `...-backing`, `...-authorization`.
- **CHK002-K2 — monotonic current.** Tx1 reserves from `next_checkpoint_revision`; Tx2 requires the descriptor revision to equal the reservation and exceed the currently published revision. Store uniqueness plus CAS prevents stale/late completion from regressing current. Direct cases: `CHK002-DC-K2-equal`, `...-lower`, `...-late`.
- **CHK002-K3 — failure retains allocation/current.** CHK002 dependencies expose no release/terminate capability; every pre-Tx2 failure asserts current before==after, allocation identity before==after, owner `ended_at` unchanged and release calls zero. Direct case: `CHK002-DC-K3-release-capability` rejects an injected release/provider hook.
- **CHK002-K4 — supported capture set only.** Capture success proof is created only after every entry is directory/regular/symlink and the complete manifest validates. A single special member aborts the whole operation. Direct cases: `CHK002-DC-K4-fifo`, `...-socket`, `...-device`, `...-unknown`.
- **CHK002-K5 — no symlink follow / no mount crossing.** Workspace root is supplied only by the bound ENV003 owner registry, not by a caller field. The walker uses no-follow metadata, records symlink text without opening the target, compares every traversed directory/file `st_dev` to the root device, and excludes foreign-device subtrees. Direct cases: `CHK002-DC-K5-symlink-escape`, `...-foreign-device`, `...-caller-root`.
- **CHK002-K6 — bytes are not authority.** The storage wrapper can return verified backing facts/object refs only; it has no Store/current-pointer writer. Only the control-plane Tx2 service can publish after fenced authorization. Direct cases: `CHK002-DC-K6-object-ref`, `...-put-return`, `...-signed-url`.

## 4. Protocol ordering

1. Receive typed Save request through the future bounded internal caller (RES/API/WIR remain out of scope).
2. Resolve prior request-key history. Same key+input observes prior op/result; same key+different input conflicts.
3. Tx1 atomically rechecks tenant/current owner/no live execution/no active operation, reserves revision and op token, and performs the Controller-bound Save state transition.
4. Dispatch a typed ENV003 Save-capture command carrying only server-owned identities, a scoped storage capability/reference and bounds; never an arbitrary root/key/shell hook.
5. Node verifies the exact owner/incarnation/allocation/op fence and true quiescence.
6. Capture and validate the entire tree; canonicalize manifest; build PAX; validate the generated archive against the same CHK001 manifest using CHK003 helper semantics.
7. Put archive/manifest to unique op-scoped keys; verify completed backing by readback/head and exact size+SHA-256.
8. Return authenticated completion facts. No completion path can carry a release/READY/restore effect.
9. Tx2 recomputes/checks CHK001 publication authorization against current durable facts and commits descriptor+pointer+op terminal atomically.
10. On CAS loss, retain prior current/allocation and classify uploaded bytes as non-authoritative orphan. No cleanup delete is attempted.

## 5. Must-not boundaries

No restore/install; no historical fallback/rollback; no compute or provider release; no allocator state mutation; no autosave/dirty tracking; no retention browse or GC; no RES001/RES002/API002/WIR001 wiring; no edits to CHK001 public contracts without Controller amendment; no caller-selected absolute Workspace Root; no caller-selected raw storage key; no shell/archive hook; no symlink following; no foreign mount traversal; no Fs power-loss claim; no OSS/production durability claim unless that tuple actually ran.

## 6. Real environment

Required codec/storage tuple uses real Linux. Gate with `RUNX_CHK002_REAL_LINUX=1`, `RUNX_CHK002_FS_STORAGE=1`; when ext4 fidelity is asserted also require `RUNX_CHK002_EXT4=1` and a private ext4 `TMPDIR` (WSL `/tmp` is tmpfs and is not accepted for that claim). Root-only FIFO/device/mount fixtures additionally require `RUNX_CHK002_WSL_ROOT=1` and are describe-owned. Tests never restart shared services and never use host networking.

`RUNX_CHK002_OSS=1` gates a separately configured OSS transport tuple. If it is not supplied, evidence must say `OSS_PRODUCTION_DURABILITY=NOT_CLAIMED`; Fs PASS cannot substitute for it.

## 7. Stop conditions

Stop as `EXECUTION_PACK_INVALID` / `TASK_PACK_DEFECT` for: unresolved Q1 at Builder claim; literal bind placeholders; ENV003 merged surfaces lacking a typed bounded Save handler/quiescence seam without modifying S0 contracts; need for a new root package/dependency/S5 edit; need to edit CHK001 contract without explicit amendment; need to release compute; need to wire RES/API/WIR; required Linux/Fs tuple unavailable at validation; or any implementation pressure to infer currentness from object presence.
