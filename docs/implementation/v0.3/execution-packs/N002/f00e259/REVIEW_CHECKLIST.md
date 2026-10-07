# N002 production F1 — Review Checklist (fresh isolated subagent, exact-HEAD)

Identity & scope
- [ ] live PR head/tree/base pinned; write set exactly per contract
- [ ] frozen N001 blob 54491ead… unchanged (re-derive)
- [ ] no F3 verifier/admission semantics weakened (diff the F3 core vs 5689ec7)

Boundary truth (the heart of this review)
- [ ] executeOne CANNOT reach Running without installed+verified+admitted gate
      (read the control flow; refusal paths proven by tests F1-U3/X1/X2/X3/X5)
- [ ] job process actually confined (nsenter/netns on process backend; container
      backends join the netns) — no path that spawns outside the gate
- [ ] independent watchdog survives agent death (F1-X7 test/evidence)
- [ ] CP persistence via D003 store, recovered on restart (F1-U4/X6)
- [ ] budget/rate-cap semantics identical to F3 (F1-U5)
- [ ] reserved-env #97 regressions green

Evidence
- [ ] deterministic gates all exit 0 at exact head (raw logs)
- [ ] evidence bundle SHA256SUMS covers every artifact; recompute (full|sampled, N/M)
- [ ] real-kernel integration evidence honestly labeled (NOT real Aliyun; E3 separate)
- [ ] no secrets; no release/INT001/VAL001 claims

Verdict: terminal with FINDINGS=P counts, MERGE_AUTHORIZATION, FINAL.
