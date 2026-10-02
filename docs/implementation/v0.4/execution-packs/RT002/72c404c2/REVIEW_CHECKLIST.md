# Review Checklist — RT002 @ 72c404c2964a9c2ca486caaf80948fe81a51cfa4

For the required fresh independent exact-SHA concern review (WEB_REVIEWER or isolated local READ-ONLY reviewer). The reviewer must not be the RT002 Builder or the Controller for this subject.

```yaml
exact_identity:
  - PR head == dispatched requested_head_sha; any HEAD change voids the review (HEAD_DRIFT)
  - PR base is version/v0.4.0; merge-base contains the bound base_sha recorded at binding
  - MANIFEST carries no 72c404c2964a9c2ca486caaf80948fe81a51cfa4 placeholder; dependency_completion is exactly [RT001@<merge SHA>] matching the recorded RT001 merge
  - evidence files under verify/v0.4-rt002/ bind the same HEAD; code commit C -> evidence commit E delta touches only verify/v0.4-rt002/**; SHA256SUMS recomputed from committed blobs

authority:
  - Task Pack W1-R1 §RT002 (blob 75326dcf0122d5b562929100955a2c6c5771b6af) contract/tests/acceptance satisfied
  - changed paths ⊆ MANIFEST allowed_write_set; no edit to contracts (S0), Store/schema (S1), gateway/runner (S2/S3), packages/control-plane/src/index.ts, root manifests/lockfile/toolchain (S5), or other packages
  - no new package introduced; packages/control-plane/package.json unchanged (no new dependency)
  - Execution Pack not modified by the PR; base_sha not silently rebound

contract_and_failure:
  - every TEST_MATRIX id (kernels K1..K5; oracles P1..P4, N1..N7, F1..F3) has a test that would fail on a violating implementation, named with its id
  - argv is pure and allow-listed; no request field reaches entitlement/network/mount/builder/output-type flags; no shell string invocation
  - success result carries manifest digest + manifest/index media type, never config image ID / tag / short digest; digest verified retrievable for the selected platform after push
  - staging containment enforced (traversal/absolute/duplicate/symlink-ancestor/special members/quota/Dockerfile-outside all rejected); staging removed on success, failure and ambiguity
  - secret-bearing request against unsupported capability rejected pre-invocation; no secret value in argv/env/logs/results/provenance/fixtures; captured logs redacted with sanitizeErrorText + configured values
  - publication not positively verified is PUBLICATION_AMBIGUOUS or FAILED — never success, never READY semantics, never silently retried as a fresh build
  - context object hash verified before extraction; .dockerignore passed through unparsed; no Dockerfile parsing anywhere
  - adapter persists nothing, deletes no registry object, schedules nothing
  - merged RT001 module consumed read-only; export names match the merged RT001 completion identity
  - no weakened/deleted pre-existing tests; counts ≥ binding-time baseline with zero failures

real_tuple_evidence:
  - tuple identity recorded: WSL Ubuntu, Node 24 (/usr/local/bin), docker 29.1.3, buildx 0.30.1, docker-container builder, throwaway loopback registry:2
  - in-run backend/frontend identity captured (client version, builder name/driver, backend image identity where obtainable) — L2 §10 U1 limit closed
  - sanitized argv, metadata, digest, independent cold retrieval output (P4), sentinel/ARG/target proof (P3), negative outcomes (N6/N7/F1/F2), staging-removal proof (F3)
  - explicit non-claims present: no production registry/TLS/region tuple unless actually run; no hostile-Dockerfile containment; no READY/persistence claim

l3:
  - docs/implementation/v0.4/l3/RT002_dockerfile-build-adapter.md has interface inventory, kernel predicates K1-K5 mapped to code, P/N/F oracles and owner attribution (RT001 contract / RT002 adapter / RT003 persistence / INT001 assembled reuse / VAL001 validation)
  - no RT003 persistence seed; no real production-registry claim
```

Result vocabulary: `REVIEW_PASS / CHANGES_REQUESTED / VALIDATION_REQUESTED / BLOCKED` with P0–P3 findings and `MERGE_AUTHORIZATION=YES|NO`. Review PASS is task-level only; it is not RT003/INT001/VAL001/release evidence.
