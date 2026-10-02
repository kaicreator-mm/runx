# Review Checklist — RT001 @ 615dadd0

For the required fresh independent exact-SHA concern review (WEB_REVIEWER or isolated local READ-ONLY reviewer). The reviewer must not be the RT001 Builder or the Controller for this subject.

```yaml
exact_identity:
  - PR head == dispatched requested_head_sha; any HEAD change voids the review (HEAD_DRIFT)
  - PR base is version/v0.4.0; merge-base contains 615dadd01895a325be2246f99c9f037e4dd8ed33
  - evidence files under verify/v0.4-rt001/ bind the same HEAD; SHA256SUMS recomputed from committed blobs

authority:
  - Task Pack W0-R1 §RT001 (blob 5d780015be4026684fd1315d759fc90caf21d82e) contract/tests/acceptance satisfied
  - changed paths ⊆ MANIFEST allowed_write_set; index.ts diff is exactly one additive export line
  - no edit to runtime.ts/job.ts/agent.ts/common.ts/compute.ts, other packages, manifests, lockfile, root dotfiles
  - Execution Pack not modified by the PR; base_sha not silently rebound

contract_and_failure:
  - every TEST_MATRIX id (P01-P06, N01-N09, F01-F05) has a test that would fail on a violating implementation
  - legacy RuntimeRefSchema/RuntimeRevisionSchema/JobSpecSchema behavior unchanged; old prebuilt Job needs no revision id
  - manifest digest vs config id vs mutable tag distinguished; READY requires complete verified publication
  - fingerprint is conservative full-context (includes ignore definition), not a Dockerignore parser
  - no secret value field; unsupported secret capability fails closed
  - module is pure (no child_process/fs/net/registry/SQLite/env reads)
  - no Environment-private runtime type; Job+Environment share one projection
  - no weakened/deleted pre-existing tests; counts ≥ baseline (contracts 23, full 1018) with zero failures

l3:
  - docs/implementation/v0.4/l3/RT001_runtime-revision-contract.md has interface inventory, field/invariant matrix, predicates, P/N/F oracles and owner attribution
  - no RT002/RT003 production implementation seed; no real build/reuse/registry claim
```

Result vocabulary: `REVIEW_PASS / CHANGES_REQUESTED / VALIDATION_REQUESTED / BLOCKED` with P0–P3 findings and `MERGE_AUTHORIZATION=YES|NO`. Review PASS is task-level only; it is not INT001/VAL001/release evidence.
