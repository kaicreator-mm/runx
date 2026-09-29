# W001 Review Checklist

Reviewer should bind conclusions to the exact PR HEAD and compare against JIT base `111ba81e9a62cdf1347888fe8ce8ccab901350d7`.

- [ ] Write set stays within W001 adapter/bootstrap ownership or every exception is justified.
- [ ] Version-sensitive facts bind to Woodpecker `v3.18.1@128113e5efa7272a057b41288baf1d02f11de57b` or a recorded real 3.18.1 tuple.
- [ ] Generic Job/Lease/Provider authority is unchanged.
- [ ] `WOODPECKER_MAX_WORKFLOWS=1` and required connection env are evidence-backed.
- [ ] No long-lived provider credentials or real Woodpecker secrets enter bootstrap fixtures/logs.
- [ ] Unknown/malformed 2xx responses fail explicitly instead of becoming zero/empty success.
- [ ] 5xx retries are bounded; 400/401/timeout classifications do not create hidden retries.
- [ ] Agent/token creation and rollback are ownership-scoped and idempotent.
- [ ] Repeated scaler ticks cannot create duplicate active ECF ownership for one intent.
- [ ] Sanitized fixture evidence is not mislabeled as real 3.18.1 integration evidence.
- [ ] Focused typecheck/tests pass or exact pre-existing baseline failures are proven.
- [ ] Repository regression does not introduce new failures.
- [ ] PR is one concern and contains no network/provider/core semantic changes.

Escalate review to REQUIRED/high-capability if credential authority, Generic Job/Lease semantics, or another high-risk boundary changed.