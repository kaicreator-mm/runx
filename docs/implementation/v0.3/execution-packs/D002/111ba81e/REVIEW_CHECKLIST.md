# D002 Review Checklist

Bind review to exact PR HEAD and JIT base `111ba81e9a62cdf1347888fe8ce8ccab901350d7`.

- [ ] SQLite is the sole mutable runtime NodeImage authority after first seed.
- [ ] Config seeds only an empty/uninitialized durable registry and cannot later roll back active state.
- [ ] Revision payload and active identity are both durable.
- [ ] Same id + same payload is idempotent; same id + different payload fails closed.
- [ ] Active identity cannot reference a missing revision and update is atomic.
- [ ] Unknown/corrupt explicit active identity fails closed; no newest-image fallback.
- [ ] File-backed close/reopen tests prove actual durability.
- [ ] Scheduler consumes the reconstructed single registry authority with unchanged image-selection semantics.
- [ ] Existing Admin/CLI mutation surfaces update durable authority rather than a local cache.
- [ ] Existing DB migration/first-start seed behavior is deterministic.
- [ ] No worker-image baking/provider/general-registry scope leaked into D002.
- [ ] Focused typecheck/tests pass or exact unrelated baseline failure is demonstrated.
- [ ] Full regression introduces no new failure.
- [ ] PR remains one concern and review is performed because persistent-state authority changed.
