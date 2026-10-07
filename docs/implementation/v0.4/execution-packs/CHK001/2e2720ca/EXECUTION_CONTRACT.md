# CHK001 execution contract — Checkpoint Contract

> **BOUND — authoritative state (Controller reconciliation, 2026-10-02).** This pack is bound to `version/v0.4.0@2e2720caeb6832b0292382dbb2b94709490afd0c` (pack commit `d23ae3e9b15432daf589eb778290371ea2fc8668`; dependency completion RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4, ENV001@2e2720caeb6832b0292382dbb2b94709490afd0c) and is `PACK_CURRENT` for its builder dispatch. Any wording below that calls this pack a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded by this banner. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

**State:** DRAFT / advisory only under analysis dispatch `v0.4-CHK001-P1`. This pack is intentionally unbound until ENV001 is accepted and merged. `MANIFEST.yaml` carries `<BIND_AT_ENV001_MERGE>` placeholders; a Builder MUST treat this draft as `PACK_INVALID` until the Controller performs the JIT bind and emits a separate Builder dispatch.

**Preparation baseline:** `version/v0.4.0@3a1250e65aa8ef8ee1150c105306ffece7517c0e`, tree `373329be74439ea23277bdf613cc51c27a4d5d3b`. **Normative Task Pack:** W0-R1 §CHK001 at `f23fdc95e3ce3887a10a1bc67c03beb832f1013f` (blob `5d780015be4026684fd1315d759fc90caf21d82e`) plus its shared frozen inputs/common rules. Frozen L2 is `b099c8515af0b41c0dd4efc9d0efdf487865a017`. Pinned ADS is `88aa35a6ac6ceec859c7c1d9114828873842c0c5`.

Issue `#114`; `RISK=high`; `REVIEW_POLICY=required`; `L3_REQUIRED=YES`; `AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION`. Dependency completion at final binding is exactly RT001 plus ENV001. RT001 is already integrated as `RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4`; ENV001 must be replaced with its accepted/merged completion identity by the Controller.

## 1. Required end state

1. A pure versioned Checkpoint/Workspace contract under `packages/contracts` that represents exactly one active-owner POSIX `/workspace` and its bounded canonical manifest. Supported entry kinds are directory, regular file and symlink only. Regular/binary bytes, tree shape and ordinary executable/mode bits are represented; symlink targets are opaque and are not followed for outside bytes.
2. Explicit exclusions remain contract facts: UID/GID, ACLs, xattrs, timestamps, hard-link identity, outside-root state, rootfs, process/memory state and foreign mounts are not promised by Checkpoint fidelity.
3. Manifest/path validators fail closed on absolute paths, parent traversal, duplicates, link-ancestor writes, unsupported versions, forbidden/special entry kinds, and configured count/size/quota overflow. Unsupported socket/device/FIFO/special entries reject the whole Save contract outcome; no silent omission is representable as success.
4. An immutable Checkpoint descriptor binds checkpoint ID, tenant, Environment membership, strictly increasing published revision with gaps allowed, workspace contract version, pinned RuntimeRevision/platform compatibility, archive + manifest integrity/size, immutable backing object references, producing Environment operation/owner/generation and commit time. Persisted identity never contains signed URLs.
5. Pure Save/publication predicates and ports encode the frozen ordering: current READY + truly idle owner + unique op reservation → capture intent → durable completed backing and bytes/size/hash verification → one fenced metadata commit that inserts the descriptor and advances current pointer together. Object presence alone is never currentness. Stale currentness/CAS, failed/partial upload, or crash before pointer commit cannot advance current.
6. Pure restore compatibility/installation predicates and ports pin one current descriptor, verify tenant/environment/workspace version/runtime revision/platform/revision/integrity before install, require private staged validation, and permit same-filesystem install only after the staging result is complete. The restore contract never grants Environment READY; ENV lifecycle/owner/enforcer currentness remains ENV-owned.
7. Focused contract tests and public-safe oracle fixtures cover every Positive / Negative / Failure-oracle statement from Task Pack §CHK001. No real tar/object/SQLite/filesystem behavior may be claimed by these pure tests; CHK002/CHK003 own those implementations and real proofs.
8. Focused L3 `docs/implementation/v0.4/l3/CHK001_checkpoint-contract.md` records versioned interfaces, fidelity/exclusion matrix, publication/currentness predicates, restore compatibility predicates, all test-oracle mappings and owner attribution.
9. Shared export integration is serialized slot 3 only: add exactly one `export * from "./checkpoint.ts";`-equivalent line to `packages/contracts/src/index.ts` immediately after the final merged ENV001 export line. No other `index.ts` edit.

## 2. Authority and dependency boundaries

- **RT001 is consumed, never redeclared.** On the preparation base `packages/contracts/src/runtime-revision.ts` exports `RUNTIME_REVISION_CONTRACT_VERSION`, `RuntimeRevisionRecordSchema`/`RuntimeRevisionRecord`, `ManifestDigestSchema`/`ManifestDigest`, readiness/currentness predicates and the consumer-neutral revision projection. CHK001 may reference the merged runtime revision identity/platform/digest kinds; it does not create an Environment-private runtime type or modify RT001.
- **ENV001 is consumed, never redeclared.** It is not present on the preparation base. Phase-A branch `task/v0.4-ENV001-environment-contract@2ce6dbc8c03484c5a522447c0010de9ce4de524e` is informational only and currently defines `ENV001_CONTRACT_VERSION`, `EnvironmentSchema`/`Environment`, `RuntimeOwnerSchema`/`RuntimeOwner`, `EnvironmentOperationSchema`/`EnvironmentOperation`, idle/current-owner facts and lifecycle predicates. The Controller MUST re-read the actual merged ENV001 exact identity/export set at bind time. The draft must not depend on the branch head as a completion identity.
- **No lifecycle duplication.** CHK001 may consume Environment/owner/op identity and idle/currentness facts needed by Save/restore predicates. It never defines Environment states, owner replacement, Release/Resume orchestration, allocation or command replay.
- **No implementation leakage.** No tar/PAX codec, object adapter/upload, SQLite schema/transaction, filesystem extraction/replacement, Save service, provider/network effects, runtime command execution or GC implementation in CHK001.
- **No new package/dependency.** `packages/contracts/package.json` on the preparation base has only `zod`; existing common/runtime/environment contracts are sufficient. Package manifests, lockfile and root toolchain files are read-only.

## 3. Draft contract shape (F1 implementation mapping, subordinate)

The Builder may choose exact internal syntax/module splitting after binding, but the frozen semantics above must remain observable through versioned declarations and pure predicates. A minimal mapped surface is expected to include equivalents of:

- contract/version constants for CHK001 and the Workspace contract;
- `WorkspaceManifestEntry` / `WorkspaceManifest` plus bounded limits and a deterministic canonical identity function;
- path/layout validation that distinguishes directory, regular file and symlink and detects duplicate/link-ancestor/special/quota violations;
- `CheckpointDescriptor` plus immutable archive/manifest/object reference fields and pinned runtime/environment production identity;
- publication attempt/currentness input and a pure predicate that authorizes current-pointer advancement only when durable backing + exact current Environment/owner/op/generation/state-version facts match;
- restore compatibility input and pure predicate distinguishing absent reference, missing/corrupt/wrong descriptor and valid descriptor;
- capture/backing/publication/staged-restore ports only, with no implementation.

Any proposed field or predicate that changes Product/L2 semantics rather than representing them is `TASK_PACK_DEFECT` / `ARCHITECTURE_CONTRADICTION`, not Builder discretion.

## 4. Validation gates after Controller binding

All required repo gates run on the final exact code commit C in a clean/local validation environment; evidence is committed afterwards as E under `verify/v0.4-chk001/**` only, following the project evidence-binding convention.

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/contracts typecheck
pnpm exec vitest run --project @ecf/contracts
pnpm typecheck
pnpm test
```

The final evidence records base/target, C and tree, host/OS/Node/pnpm/git identity, each command/exit/test count, raw `.txt` output and `SHA256SUMS` over committed evidence bytes (or the project-recorded normalization method). Final test counts must not regress from the Controller's binding-time baseline. Builder feedback before final binding/HEAD is not completion evidence.

Pure CHK001 tests are contract evidence only. They MUST explicitly state that they do not prove real Linux PAX fidelity, symlink behavior, object-store durability, SQLite crash/power-loss semantics, filesystem staged replacement or real restore. Those proofs belong to CHK002/CHK003 and later integration/validation owners.

## 5. Stop conditions

Stop and route to the Controller; never weaken an oracle or silently widen scope:

- the draft still contains any `<BIND_AT_ENV001_MERGE>` placeholder at Builder claim time (`PACK_INVALID`);
- ENV001 is not accepted/merged or its completion identity differs from the Controller binding record (`WAITING_DEPENDENCY` / `PACK_STALE_MATERIAL` as applicable);
- the final base changed in any declared `material_paths` after binding without a Controller impact/rebind decision;
- the merged ENV001 surface cannot supply the Environment/owner/op/currentness identities required by frozen CHK001 semantics without changing ENV001 (`TASK_PACK_DEFECT` / architecture contradiction);
- a required CHK001 behavior needs tar, object, SQLite or filesystem implementation in this task;
- an exact canonicalization/path rule cannot be derived without making a new public semantic choice above F1; route instead of inventing it;
- any edit outside `allowed_write_set`, including package manifests/lockfile, RT001/ENV001 modules, Store, node-agent, storage, CP lifecycle, provider/network or CLI wiring;
- real host/tooling unavailable for required repo gates after execution starts: report `BLOCKED` with command/exit/raw output; do not convert a static/type result into a full gate PASS.

## 6. Review and completion

After local validation/evidence, open one focused PR from `task/v0.4-CHK001-checkpoint-contract` to `version/v0.4.0`. A fresh independent exact-SHA reviewer must verify the final evidence-bound head, full write set, all mapped Task Pack Positive/Negative/Failure requirements, no upstream schema duplication and the slot-3 export. Review PASS is CHK001 concern evidence only; it is not CHK002/CHK003/INT001/VAL001/Release PASS. Merge requires separate Controller authorization.

### Draft-specific open question

W0-R1 §CHK001 has textual Positive / Negative / Failure oracles but no explicit kernel/oracle IDs. This draft preserves those requirements verbatim-by-meaning in `TEST_MATRIX.yaml` and `FAILURE_MATRIX.yaml` and does not invent frozen IDs. Before Builder dispatch, the Controller must either confirm that textual-case coverage is the intended W0-R1 mapping or issue a new Task Pack revision that supplies IDs; a Builder may not create normative IDs itself.
