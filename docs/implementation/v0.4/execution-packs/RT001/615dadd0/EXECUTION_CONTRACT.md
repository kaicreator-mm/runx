# RT001 exact-base execution contract — RuntimeRevision Contract

**Exact base:** `version/v0.4.0@615dadd01895a325be2246f99c9f037e4dd8ed33` (tree `e9529633e5705c554e225b5a5230881951e3009f`). **Task Pack:** W0-R1 §RT001 at `f23fdc95e3ce3887a10a1bc67c03beb832f1013f` (blob `5d780015be4026684fd1315d759fc90caf21d82e`) plus its shared frozen inputs and common rules — normative. This Execution Pack only maps that authority onto this base and narrows execution freedom. It does not restate, extend or reinterpret the frozen contract; where this file and the Task Pack/L2/PRD seem to differ, the higher authority wins and the difference is routed as `EXECUTION_PACK_INVALID`.

Issue `#112`. Risk high. `AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION`: public semantics, invariants, security and oracles are fixed; module internals/syntax may vary inside the write set. No dependency completion identities are required (dependency root).

## 1. What must exist at the end (from Task Pack §RT001, mapped)

1. A new versioned pure contract module `packages/contracts/src/runtime-revision.ts` (optionally split under `packages/contracts/src/runtime-revision/`) containing zod schemas, inferred types, validators, predicates and the legacy projection for:
   - BuildSource / BuildRequest / BuildBackend result port (L2 §4/§5 field minimums);
   - RuntimeRevisionRecord with `source_kind` `dockerfile | prebuilt`, tenant/visibility, source/build identity, platform, immutable repository + OCI manifest digest, created time, private evidence/provenance reference and compatible legacy projection;
   - READY / non-READY publication predicates and the build-token/input/tenant currentness predicate;
   - ConsumerReference (tenant, revision_id, consumer kind+ID) and the retain-on-uncertainty predicate;
   - conservative full-context input fingerprint (identity function over the submitted snapshot including the ignore definition — no Dockerignore parsing).
2. Focused tests `packages/contracts/test/runtime-revision*.test.ts` with positive / negative / failure oracle coverage per `TEST_MATRIX.yaml`.
3. Focused L3 `docs/implementation/v0.4/l3/RT001_runtime-revision-contract.md`: versioned interface inventory, field/invariant matrix, semantic predicates, positive/negative/failure oracles, owner attribution (RT001 vs RT002/RT003/INT001/VAL001). No production implementation seed for RT002/RT003.
4. One additive line in `packages/contracts/src/index.ts` (serialized slot 1) exporting the RT001 module.
5. Sanitized exact-HEAD evidence under `verify/v0.4-rt001/`.

## 2. Base-specific binding rules (narrowing)

- **Legacy names are reserved.** `packages/contracts/src/runtime.ts` already exports `RuntimeRevisionSchema`/`RuntimeRevision` (legacy image/digest/arch/libc/requirements description), `RuntimeRefSchema`/`RuntimeRef`, `OciDigestSchema`, `LibcSchema`, `NodeImage*`. These are the compatibility boundary consumed by `job.ts` (`JobSpec.runtime`), `agent.ts` (`JobAssignment.runtime`) and control-plane `server.ts`/`agent-gateway.ts`/`config.ts`. RT001 MUST NOT edit, rename, re-export-shadow or change the meaning of any of them. The legacy projection of a RuntimeRevisionRecord MUST produce values that parse under the existing `RuntimeRefSchema` (and, where it projects a full description, the existing `RuntimeRevisionSchema`) unchanged.
- **No export-name collisions.** `index.ts` uses `export *` over every module; any duplicate exported identifier is a typecheck failure. All RT001 exported identifiers must be new names (e.g. `RuntimeRevisionRecord*`, `BuildSource*`, `BuildRequest*`, `BuildBackend*`, `RuntimeConsumerReference*`, `RT001_*`). Never reuse `RuntimeRevision`, `RuntimeRevisionSchema`, `ExecutionSpec*`, `Id*`, `Timestamp*`.
- **Versioning without a new registry.** The base has no shared contract version registry. RT001 declares its own contract version as an exported literal inside its module (for example `RUNTIME_REVISION_CONTRACT_VERSION`) and validates it on records. Do not create a central registry file; that would be a new shared file outside this pack.
- **Reuse, do not fork, base primitives.** Use `OciDigestSchema` (sha256 manifest digest form), `ArchSchema`, `IdSchema`, `TimestampSchema`, `stableStringify`, `sha256Hex` by import. Do not edit `common.ts`/`compute.ts`/`runtime.ts`.
- **Distinct digest kinds.** The record must make a config image ID, a mutable tag and an incomplete/short digest unrepresentable as the immutable manifest digest (type or validator level), and must keep repository + manifest digest as the materialization identity.
- **Secrets.** Secret inputs are references to a configured backend capability only. No field may carry a secret value. A request carrying a secret reference when the capability descriptor says unsupported must fail closed.
- **Pure only.** No `node:child_process`, network, filesystem, registry client, SQLite, timers or environment reads. `node:crypto` hashing via the existing `sha256Hex` is allowed.
- **No package/manifest/lockfile change.** `zod` is already a dependency; nothing else may be added.
- **ENV001 independence.** RT001 must not import from or define ENV001/CHK001/API001 types. A Job and an Environment consume the same authorized revision projection; express that as one consumer-neutral projection function/type plus consumer-signature tests, not as an Environment-private runtime type.

## 3. Gates (all on the final exact HEAD, raw output retained)

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/contracts typecheck
pnpm exec vitest run --project @ecf/contracts
pnpm typecheck
pnpm test
```

Baseline at this base (Controller preparation, not evidence): contracts 1 file / 23 tests; full suite 81 files / 1018 tests; all exits 0. Final counts must be ≥ baseline with zero failures; any pre-existing test change is out of scope.

Evidence: `verify/v0.4-rt001/<run-id>/` with host/OS/Node/pnpm identity, exact HEAD + tree, commands, exit codes, test counts and raw output saved as **`.txt`** (the root `.gitignore` ignores `*.log`; a gitignored log cannot be re-verified from a fresh clone), plus `SHA256SUMS`. The repository has `core.autocrlf=true` on the reference host and no `.gitattributes` rule for `verify/v0.4-rt001/`; compute digests over the committed blob bytes (`git cat-file blob`) or record the normalization method. Do not edit root `.gitattributes`/`.gitignore` (shared files); if eol normalization is required, stop and request a Controller serialized slot.

Known host side effect (observed at this base during Controller preparation): on a `core.autocrlf=true` Windows checkout, `pnpm test` rewrites `packages/network/test/__snapshots__/gateway-config.test.ts.snap` with LF line endings (EOL-only working-tree change, zero content diff). It is outside this write set: restore it (`git checkout -- <path>`) before committing; never commit it and never treat it as a snapshot update.

## 4. Stop conditions

Stop and route to Controller (Issue `#110`, copy on `#112`) — never redesign locally:

- a Task Pack/L2 contradiction or an unknown semantic choice (`TASK_PACK_DEFECT` / `ARCHITECTURE_CONTRADICTION`);
- needing to edit any file outside the allowed write set, including legacy contracts, `common.ts`, root manifests or other packages;
- live `version/v0.4.0` advancing into any `material_paths` entry before PR review (claim-time classification per ADS §7);
- inability to run the gates on a real host (`BLOCKED` with command/exit/log).

Builder output: one focused PR from `task/v0.4-RT001-runtime-revision-contract` to `version/v0.4.0` with exact-HEAD evidence, then request the required fresh independent exact-SHA review. The Builder must not self-review, approve, merge, rebind `base_sha`, edit Issue routing state beyond its execution report, or claim RT002/RT003/INT001/VAL001 behavior.
