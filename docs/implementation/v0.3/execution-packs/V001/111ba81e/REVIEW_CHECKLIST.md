# V001 Review Checklist

Bind review to exact PR HEAD and JIT base `111ba81e9a62cdf1347888fe8ce8ccab901350d7`.

- [ ] No production behavior was changed merely to make a validation fixture pass.
- [ ] Shared evidence/scenario code remains validation-only; no new runtime authority was introduced.
- [ ] Evidence scope distinguishes local/integration/E2/E3/release.
- [ ] Exact source/candidate identity is required where conclusions depend on exact code.
- [ ] Fakes/real-under-test/limitations are explicit.
- [ ] R002 regression matches the independently adopted `NARROW_DELIVERY_DEDUPE` counterexample and does not invent exactly-once semantics.
- [ ] R001 scenarios preserve the adopted real-E3 failure boundaries; local fixtures are not called E3.
- [ ] Stale attempt/epoch and external-side-effect no-replay remain separate explicit scenarios.
- [ ] Provider ambiguity/ownership scenarios preserve observe-before-destructive-cleanup and foreign-resource protection.
- [ ] Evidence serializer/fixtures exclude secrets, tokens, signed URLs and private keys.
- [ ] Deterministic sample runs produce stable semantic outcomes.
- [ ] Root tests/typecheck pass or unrelated baseline failures are exact-classified without weakened assertions.
- [ ] V001 makes no Release PASS judgement.
