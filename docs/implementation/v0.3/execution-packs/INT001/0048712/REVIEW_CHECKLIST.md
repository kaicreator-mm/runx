# INT001 — Review Checklist (fresh isolated subagent, exact-HEAD)
- [ ] live head/base pinned; write set per the Task Pack (composition/config/migration wiring + tests/fixtures + integration docs only)
- [ ] E3-2 provisioning in the AUTHORITATIVE path, idempotent (INT-U1/X2), fail-closed without it (INT-U2/X1)
- [ ] authority matrix complete, no duplicate owners; config conflicts fail closed (INT-U4/X4)
- [ ] Critical Journeys green locally (INT-U3/X3/X5); full suite green (INT-U5)
- [ ] no frozen-contract or accepted-semantics changes; no enforcement bypass introduced
- [ ] INT-E3R disposition recorded honestly (re-run or unchanged-deferred)
- [ ] evidence bundle digests recomputed; no secrets; no release claims
Verdict: terminal with FINDINGS, MERGE_AUTHORIZATION, FINAL.
