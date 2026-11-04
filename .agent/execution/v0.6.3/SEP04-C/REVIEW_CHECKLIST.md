# Independent exact-SHA Review checklist

- Reconstruct the Task contract from the Issue, frozen Task Pack, frozen DAG and current Owner decisions; do not trust Builder chat.
- Verify the exact PR HEAD, exact base SHA, Task Pack identity, Execution Pack identity and current Assurance Plan binding.
- Compare every changed path against the exact Owner-approved write set; reject any unapproved shared-file or cross-Task overlap.
- Verify public API, authorization, session, RBAC, CSRF, tenant/object ownership, audit, secret redaction, idempotency and stale/replay behavior as applicable.
- Verify unknown, partial, unavailable and ambiguous states remain truthful; no optimistic success or fabricated zero/healthy state.
- Verify the dynamic form flow has validation, review/impact confirmation and state-aware actions; browser code does not become a second authority.
- Verify required syntax/AST, backend/frontend typecheck, focused tests, package tests/build and Woodpecker evidence all bind to the same exact candidate SHA.
- Confirm Review is independent from Builder by declared logical operator/session; do not use transport account identity as the independence test.
- Record P0/P1/P2/P3, PASS/BLOCK and MERGE_ELIGIBLE_VERSION_ONLY. Review never authorizes merge, main, release, SSR deletion or deployment.
