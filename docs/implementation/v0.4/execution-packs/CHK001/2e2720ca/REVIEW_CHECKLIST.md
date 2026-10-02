# Review Checklist — CHK001 / bind-time successor

> **BOUND — authoritative state (Controller reconciliation, 2026-10-02).** This pack is bound to `version/v0.4.0@2e2720caeb6832b0292382dbb2b94709490afd0c` (pack commit `d23ae3e9b15432daf589eb778290371ea2fc8668`; dependency completion RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4, ENV001@2e2720caeb6832b0292382dbb2b94709490afd0c) and is `PACK_CURRENT` for its builder dispatch. Any wording below that calls this pack a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded by this banner. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

For the required fresh independent exact-SHA concern review after the Controller binds this draft and a Builder/Validator produces the final evidence-bound head. The reviewer must not be the CHK001 Builder, Validator that repaired source, or Controller for this concern.

```yaml
exact_identity:
  - PR head == dispatched requested_head_sha; any head drift voids the review
  - PR base == version/v0.4.0 and merge-base contains the Controller-bound base_sha
  - MANIFEST contains no `<BIND_AT_ENV001_MERGE>` placeholder
  - dependency_completion is exactly RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4 plus the Controller-recorded accepted/merged ENV001 identity
  - task branch is task/v0.4-CHK001-checkpoint-contract and the pack/task/standard identities match #114
  - all six required core artifact names are present exactly once; LOCAL_AGENT_PROMPT.md remains subordinate guidance only
  - code commit C was tested; evidence commit E changes only verify/v0.4-chk001/**; SHA256SUMS/evidence binding recomputes

authority_and_write_set:
  - frozen W0-R1 §CHK001 plus common rules are satisfied without Product/L2/DAG reinterpretation
  - changed paths are within MANIFEST allowed_write_set
  - RT001 and ENV001 modules are unchanged and consumed rather than redeclared
  - packages/contracts/package.json, lockfile/root manifests/toolchain are unchanged
  - packages/contracts/src/index.ts change is exactly one additive CHK001 export line in serialized slot 3 after ENV001; no reorder or unrelated edit
  - no control-plane Store/service, node-agent, storage adapter, network/provider/runtime, API/UI/CLI or packaging code is changed
  - no Execution Pack base_sha/dependency identity is silently rewritten by the Builder

workspace_fidelity:
  - one /workspace contract only; directory/regular/symlink are the only successful manifest entry kinds
  - regular/binary file identity and ordinary POSIX executable/mode facts are represented without text normalization claims
  - symlink target is opaque and outside-target bytes are never followed/promised
  - UID/GID, ACL, xattr, timestamps, hard-link identity, outside-root/rootfs/process/memory/foreign-mount state remain explicitly excluded
  - socket/device/FIFO/special entries reject the complete operation; no silent omission/truncated success
  - absolute/parent traversal, duplicate canonical path and link-ancestor write are rejected
  - configured size/count quotas fail closed
  - canonical manifest identity is deterministic only after successful bounded-layout validation

checkpoint_descriptor:
  - descriptor is immutable and binds checkpoint/tenant/env/revision/workspace version/runtime revision/platform/archive+manifest integrity/size/object refs/producing op-owner-generation/committed time
  - published checkpoint revision is monotonic with gaps allowed and never regresses
  - signed URLs/transient credential-bearing transport are absent from persisted descriptor identity
  - wrong tenant/env/revision/runtime/platform/workspace version or corrupt archive/manifest/size is incompatible and cannot yield install/current success

publication_currentness:
  - current pointer cannot advance before positively verified durable complete backing bytes-size-hash facts
  - exact tenant/env/generation/owner/op/state_version currentness fence is checked; stale CAS cannot publish
  - descriptor insertion and pointer advance are represented as one metadata authority decision, without holding I/O inside this pure contract
  - failed/partial upload, crash-before-pointer and stale completion preserve prior current C1
  - object presence alone is non-authoritative
  - response-loss same-key observes the same durable operation/result and does not authorize implicit recapture
  - no publication predicate authorizes compute release or Environment lifecycle transition

restore_contract:
  - absent current reference is distinct from missing backing/descriptor and from corrupt/wrong descriptor
  - membership/version/revision/runtime/platform/integrity checks occur before install authorization
  - restore requires private staged validation and full manifest recheck before same-filesystem install authorization
  - partial/unsafe restore cannot install and cannot grant Environment READY
  - restore failure preserves durable current checkpoint; no CHK001 predicate deletes it or releases ownership

oracles_and_tests:
  - every TEST_MATRIX case_key has a test that would fail on a violating pure implementation
  - every FAILURE_MATRIX scenario is either directly tested as a pure predicate/schema outcome or explicitly routed as a stop/owner boundary
  - no weakened/deleted unrelated pre-existing test
  - final contract test count and full-suite count are >= the Controller binding-time baseline with zero failures
  - W0-R1 upstream has no explicit kernel/oracle IDs; reviewer confirms Controller either accepted textual-case mapping or superseded this draft with a Task Pack revision carrying exact IDs
  - fixtures are public-safe and contain no secret/private Hidden data/signed URLs

l3:
  - CHK001 L3 records interface/version inventory and predecessor completion identities
  - fidelity preserved/excluded table is exact
  - path/canonicalization rules and Checkpoint descriptor immutability are mapped to code/tests
  - publication/currentness and restore compatibility/failure matrices are complete
  - owner attribution separates RT001, ENV001, CHK001, CHK002, CHK003, INT001 and VAL001
  - explicit non-claims state that pure CHK001 fixtures do not prove real tar/PAX/Linux/object/SQLite/filesystem durability or restore

evidence:
  - pnpm install --frozen-lockfile exit 0 on tested_sha C
  - pnpm --filter @ecf/contracts typecheck exit 0 on C
  - pnpm exec vitest run --project @ecf/contracts exit 0 on C
  - pnpm typecheck exit 0 on C
  - pnpm test exit 0 on C
  - host/OS/Node/pnpm/git identity, exact C/tree, commands/exits/counts and raw .txt outputs are retained under verify/v0.4-chk001/**
  - evidence does not claim CHK002/CHK003 real codec/storage/restore proofs
```

Result vocabulary follows the project reviewer dispatch: `REVIEW_PASS | CHANGES_REQUESTED | VALIDATION_REQUESTED | BLOCKED`, with P0–P3 findings and the violated frozen requirement or mapped case. Review PASS is CHK001 concern evidence only and is not merge/release authorization by itself.
