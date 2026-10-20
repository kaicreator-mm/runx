# CQ01 — proposed controller / independent review checklist

All boxes unchecked. A preparation PR cannot close a leaf task or satisfy CQ11.

- [ ] Confirm #580 preparation PR only changed three candidate pack directories and preflight docs, no product/tests/lock/CI/AGENTS/overrides/frozen plan.
- [ ] Verify candidate base `60c442f9cf4e897e16965ba867303ea2f1cae42c` and exact frozen TASK-PACKS/DAG/ADS pin; compare against **live** integration HEAD before any admission.
- [ ] Check all six artifacts are unique, nonempty and consistent: manifest task/Issue/base, current material paths, test/failure matrices, source map, review policy.
- [ ] Confirm #560 CQ00 is actually completed/merged and native #561 blocked-by #560 read back; no interpretation of proposed historical DAG as completion.
- [ ] Confirm R-ARCH-N/A not required for documentation, while any shared-material impact remains controller-owned.
- [ ] For CQ01, validate bounded allowed write set: README.md; AGENTS.md; docs/README.md; docs/CONVENTIONS.md; docs/ARCHITECTURE.md; docs/OPERATIONS.md; .dev-standard/PROJECT_OVERRIDES.md; documentation for v0.6.1 other than frozen TASK-PACKS/TASK-DAG/PRD/L2.
- [ ] Current/historical entrypoints distinguish source code, historic v0.6 qualified tuples and proposed v0.6.1 work; never inherit release PASS.
- [ ] Verify actual Node >=24, pnpm@10.15.1, workspace packages/* and root pnpm typecheck/test scripts against pinned manifest; published commands must have corresponding source.
- [ ] Publish four-column configuration / observed health / qualification / support matrix with unknown, unqualified, blocked and not-run states kept distinct; Native/NFS/external ingress are NOT promoted.
- [ ] Document intended CQ07 deployment-admin-only storage aggregate and unchanged report role rules; document CQ09 timeout means mutation outcome UNKNOWN and no blind retry, labeling changes as planned until implemented.
- [ ] Cross-check internal links, current docs, overlays and source-derived command list; no implementation changes.
- [ ] Apply actual concurrency / AGENTS / overrides materiality classification and serial integration strategy; no simultaneous writes to shared version HEAD.
- [ ] After later implementation exists: real source checks and failing negatives run on exact candidate SHA; missing gates NOT_RUN, unavailable tuple BLOCKED.
- [ ] No required independent leaf review, but controller admission, evidence and acceptance remain required.
- [ ] Controller explicitly authorizes integration, no main merge/tag/Release qualification implied.

**Preflight verdict:** NOT_ADMITTED; all tests NOT_RUN; Review NOT_RUN; Ready NOT_ISSUED.
