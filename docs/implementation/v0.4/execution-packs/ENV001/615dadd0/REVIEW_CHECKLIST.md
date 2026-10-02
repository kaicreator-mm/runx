# Review Checklist — ENV001 @ 615dadd0

For the required fresh independent exact-SHA concern review of the Phase B final HEAD. The reviewer must not be the ENV001 Builder or the Controller for this subject.

```yaml
exact_identity:
  - PR head == dispatched requested_head_sha; any HEAD change voids the review (HEAD_DRIFT)
  - PR base version/v0.4.0 contains RT001's merge; Controller rebind record on #113 names old base 615dadd0..., RT001 merge SHA and classification
  - evidence under verify/v0.4-env001/ binds the same HEAD; SHA256SUMS recomputed from committed blobs

authority:
  - Task Pack W0-R1 §ENV001 (blob 5d780015be4026684fd1315d759fc90caf21d82e) contract/tests/acceptance satisfied
  - changed paths ⊆ MANIFEST allowed_write_set; index.ts diff is exactly one additive line after RT001's line
  - no edit to agent.ts/lease.ts/pool.ts/job.ts/common.ts/runtime-revision*, other packages, manifests, root dotfiles
  - no import of RT001 module; revision_id opaque
  - Execution Pack not modified by the PR; base rebind only via the recorded Controller action

contract_and_failure:
  - every TEST_MATRIX id (P01-P07, N01-N09, F01-F08) has a test that fails on a violating implementation
  - fencing requires all applicable fields, not epoch only
  - execution terminal vs allocation terminal distinct; quiescence not inferred from parent exit
  - loss never RELEASED; no automatic replay; timeout never admits a new writer
  - Release: Save failure -> zero release effects; uncertain release stays RELEASING with committed checkpoint
  - Resume: no READY before verified restore; Delete tombstone denies everything afterwards
  - capability negotiation rejects Environment on legacy agents while Job flow remains accepted
  - no fake Job rows, no second scheduler, no checkpoint descriptor schema
  - no weakened/deleted pre-existing tests; counts ≥ rebound baseline with zero failures

l3:
  - docs/implementation/v0.4/l3/ENV001_environment-contract.md has complete admission, ownership/op-key, allocation/capability signature and P/N/F oracle matrices with owner attribution
  - no production Store/runner/provider implementation seed; no real lifecycle claim
```

Result vocabulary: `REVIEW_PASS / CHANGES_REQUESTED / VALIDATION_REQUESTED / BLOCKED` with P0–P3 findings and `MERGE_AUTHORIZATION=YES|NO`. Review PASS is task-level only.
