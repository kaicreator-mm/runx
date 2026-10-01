# N002 production F1 — Local Builder Prompt

You are the LOCAL Builder for the N002 production F1 JIT
(docs/implementation/v0.3/execution-packs/N002/f00e259/), exact base
f00e259 on a fresh branch task/v0.3-N002-F1-production from
version/v0.3.0. Read, in order: EXECUTION_CONTRACT.md (binding),
IMPLEMENTATION_MAP.md, TEST_MATRIX.yaml, FAILURE_MATRIX.yaml,
REVIEW_CHECKLIST.md. Authority chain: #43 admission comment 5926450800;
F3 core at 5689ec7 (do not weaken); frozen N001 blob 54491ead….

Rules: one concern per commit; tests with every seam; fail-closed is the
only direction; disclose every deviation honestly; Builder does not
self-review, does not merge, and does not claim E3. When the deterministic
gates and the local real-kernel integration evidence are green at a clean
exact HEAD, commit the evidence bundle (identity.md, commands.tsv, raw
logs, SHA256SUMS) and report STATUS=BUILT_AWAITING_FRESH_INDEPENDENT_REVIEW
with exact identities. If the mechanism is infeasible in the real worker
context, STOP and report BLOCKED with evidence — a silent enforcement drop
is the only unforgivable outcome.
