# CHK003 review checklist — pack R2

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

Every checkbox is a pre-review mechanical gate. A missing row/test/evidence mapping is not reviewer discretion: return to Controller/Builder before Independent Review.

## A. Binding/currentness

- [ ] Final base SHA/tree equal live `version/v0.4.0` after RT003 merge.
- [ ] CHK001 completion remains `855850e13cabdb495f1c6a4413bc6c6698ceb2d0` and consumed checkpoint contract is current.
- [ ] RT003 exact merged completion SHA/tree are bound.
- [ ] `RuntimeRevisionService.getRevision`, `projectForEnvironment`, `projectDescription` and backing `Store.getRevision` are each re-read on the exact RT003 merge and marked checked.
- [ ] No production-code drift from the P2 RT003 analysis reference is silently accepted.
- [ ] Current S3 holder/paths are re-read; `runner.ts`/`main.ts` are used only if still the Controller-bound S3 shared slot.
- [ ] An explicit typed CHK003 caller/registry is identified. Ordinary `JobAssignment`/runtime/source shape is not accepted as a restore discriminator.
- [ ] Runtime, policy and worker limit sources are concrete; componentwise effective bound is their minimum.
- [ ] Every binding placeholder is replaced before Builder execution.
- [ ] All positive material paths are re-read; unknown material drift fails closed.
- [ ] Six core artifacts plus `LOCAL_AGENT_PROMPT.md` are present.

## B. Refresh R2 staleness closure

- [ ] `EXECUTION_CONTRACT.md#Refresh-R2` records the P1→R2 runner-lane change with `runner.ts:49-82` and `runner.ts:484-539` evidence.
- [ ] It records concrete NET001 S3 composition at `main.ts:206-233`.
- [ ] It records the current `index.ts` export anchor at the final `oci-gated-runtime.ts` block.
- [ ] It records RT003 read-only identifiers from PR #148 and requires merge-time recheck.
- [ ] P1 anonymous S3 write-set placeholder is gone; concrete shared paths are named.
- [ ] No changed assumption is handled by silently broadening CHK003 semantics.

## C. Transport/write set

- [ ] Every allowed write-set entry has one transport classification in MANIFEST `write_transport`.
- [ ] New restore module/tests/fixtures/L3 are `web` whole-file-safe writes.
- [ ] `packages/node-agent/src/index.ts` is `local`; only additive export lines are allowed.
- [ ] `packages/node-agent/src/runner.ts` is `local_binding_gated`; no edit unless exact typed CHK003 caller/registry is bound.
- [ ] `packages/node-agent/src/main.ts` is `local_binding_gated`; no edit unless exact typed CHK003 composition is bound.
- [ ] `verify/v0.4-chk003/` is local-validator evidence, not Web Builder evidence.
- [ ] Local shared-file diffs show zero unrelated/deleted lines and match IMPLEMENTATION_MAP anchors.
- [ ] No `package.json`, lockfile, workspace/toolchain, generic storage adapter, control-plane Store/schema, CHK001 or RT003 implementation edit.

## D. Exported-boundary / §3c enforcement

- [ ] CHK003-K1 is enforced by an opaque validated-inventory boundary, not only a helper.
- [ ] `CHK003-DC-K1-RAW-INVENTORY` directly attempts raw/forged extractor construction and is rejected before writes.
- [ ] CHK003-K2 is enforced by installer requiring staged-validation proof.
- [ ] `CHK003-DC-K2-UNVERIFIED-STAGING` rejects mismatched/unverified staging before rename.
- [ ] CHK003-K3 is enforced at strict path/root construction plus no-follow fs operations.
- [ ] `CHK003-DC-K3-ESCAPE-ROOT` rejects absolute/traversal/symlink-ancestor construction before mutation.
- [ ] CHK003-K4 is structurally enforced through a read-only storage port and one atomic install commit point.
- [ ] `CHK003-DC-K4-MUTATING-DEPS` rejects put/delete/READY/historical-fallback effect capabilities at the exported constructor.
- [ ] CHK003-K5 uses a closed typed result boundary and sanitized evidence.
- [ ] `CHK003-DC-K5-BAD-RESULT` rejects unknown result classes and proves sensitive storage evidence is not emitted.
- [ ] `CHK003-DC-NO-HISTORICAL`, `DC-NO-READY`, `DC-NO-MUTABLE-RUNTIME`, `DC-NO-SYMLINK-FOLLOW`, `DC-NO-COPY-FALLBACK`, `DC-NO-WIRE-INFERENCE` all exist and pass literally.
- [ ] Type-level unrepresentability is accompanied by `@ts-expect-error` where it materially proves the boundary; runtime strict rejection still exists for JS/unknown input when required.

## E. Verify-before-extract

- [ ] Strict CHK001 request/descriptor parse occurs first.
- [ ] Wrong current checkpoint/tenant/Environment/workspace identity rejects before staging mutation.
- [ ] Exact RT003 revision/platform/manifest facts are resolved and compared before fetch/extraction.
- [ ] Archive + manifest size/hash are verified before extraction.
- [ ] Complete archive inventory validates before first extracted-tree write.
- [ ] Absolute, parent traversal, noncanonical and duplicate paths reject.
- [ ] Only directory/regular file/symlink members are accepted.
- [ ] Link-ancestor descendant writes reject before extraction.
- [ ] Effective quotas are componentwise `min(runtime, policy, worker)`; missing authority fails closed.
- [ ] Pre-inventory negatives prove extraction/member-write/install calls are zero.

## F. Staging/confinement/install

- [ ] Staging is fresh/private/operation-unique and target remains untouched before commit.
- [ ] Staging and target `stat.dev`/equivalent are equal on the real tuple.
- [ ] No extraction write escapes staging.
- [ ] Directories/regular files are created before symlinks.
- [ ] Validation/extraction/reverification never follows a symlink ancestor.
- [ ] Staged rewalk proves paths/types/modes/file sizes+hashes/symlink targets exactly match manifest.
- [ ] Installer is reachable only with compatibility + staged-validation proof.
- [ ] Install is one same-filesystem atomic rename; copy fallback count is zero.
- [ ] Rename is the commit point; any earlier failure leaves target unchanged.
- [ ] Outside-root sentinel is unchanged on success and every failure.

## G. Failure fidelity/effects

- [ ] Missing → `CHECKPOINT_MISSING`.
- [ ] Byte/tree corruption → `CHECKPOINT_CORRUPT`.
- [ ] Tenant/Environment/checkpoint mismatch → `CHECKPOINT_WRONG_MEMBERSHIP`.
- [ ] Workspace/runtime/RT003 identity mismatch → `CHECKPOINT_INCOMPATIBLE`.
- [ ] Unsafe member → `UNSAFE_MEMBER`.
- [ ] Effective quota breach → `QUOTA_EXCEEDED`.
- [ ] Pre-commit filesystem/extraction/install interruption → `STAGING_INTERRUPTED`.
- [ ] Every pre-commit failure proves target unchanged, checkpoint put/delete=0, READY=0, historical fallback=0 and staging cleanup convergence.
- [ ] Repeated cleanup is idempotent.
- [ ] Errors are sanitized; no credentials/signed URLs/storage internals/foreign evidence.
- [ ] There is no CHK003 Store write, schema/DDL change or metadata transaction.

## H. Frozen oracle coverage

- [ ] Frozen keys `CHK003-P1`, `P2`, `N1`–`N8`, `F1`, `F2` map one-to-one to tests/evidence and remain named unchanged.
- [ ] P1 proves binary bytes/executable mode/directory/symlink target fidelity.
- [ ] P2 proves outside-root sentinel confinement on success.
- [ ] N1–N4 prove pre-fetch/pre-extract membership/backing/runtime failures with zero effects as applicable.
- [ ] N5/N6/N7 use generated malicious archive variants and prove zero extraction before inventory acceptance.
- [ ] N8 tests each of runtime/policy/worker as the minimum plus missing/invalid authority.
- [ ] F1 injects at directory/file/mode/symlink/reverify/rename boundaries.
- [ ] F2 proves repeated cleanup convergence.

## I. Real environment and fixture lifecycle

- [ ] Real tuple requires `RUNX_CHK003_REAL_LINUX=1`, Linux, WSL Ubuntu ext4; no Windows substitute.
- [ ] N7 privileged fixture setup, when needed, requires separately authorized `wsl -u root` and `RUNX_CHK003_WSL_ROOT=1`.
- [ ] Every `describe` owns its `mkdtemp` root/archive/staging/target/outside sentinel and tears it down itself.
- [ ] Mutable fixture state is not shared across describes.
- [ ] No nested daemon uses host networking.
- [ ] Docker and registry are marked not-required/non-claims for CHK003; they are not used to claim the Linux restore tuple.
- [ ] Exact candidate code SHA passes install, node-agent typecheck/tests, repo typecheck/tests and real Linux tuple.
- [ ] Evidence records host/distro/kernel/ext4/Node/pnpm/SHA/tree/storage backend/same-filesystem identity.

## J. Builder self-review / Controller pre-review gate

- [ ] Builder report contains every checklist row + K1–K5 + P1/P2/N1–N8/F1/F2 + all `CHK003-DC-*` cases mapped to code location and test name.
- [ ] Any unmapped row is fixed or reported as a blocker before `IMPLEMENTATION_READY`.
- [ ] Controller mechanically compares IDs before posting Independent Review.
- [ ] Evidence commit is evidence-only per protocol binding convention.
- [ ] Fresh Strong-capable Independent Reviewer is not the Builder/Validator context and reviews exact head/write set/evidence.

## K. Completion/non-claims

- [ ] CHK003 never grants Environment READY.
- [ ] CHK003 never selects an older checkpoint or repairs/deletes checkpoint backing.
- [ ] CHK003 never infers invocation from generic Job wire shape.
- [ ] CHK003 PASS does not imply RES002/API002/WIR001/VAL001/Release PASS.
- [ ] Docker/registry/OSS/power-loss claims remain absent unless separately authorized and actually proven.
- [ ] Merge requires separate Controller authorization.
