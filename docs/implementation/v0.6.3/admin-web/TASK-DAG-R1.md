# SEP01 R1 — Formal Admin-Web Task DAG (Controller materialization plan)

**Parent:** #725 / Product #696
**Frozen baseline:** `version/v0.6.3@5b451d0b162b58548b37f034f6fcede7a7a5e20a`
**Task Pack set:** [#725 Task Pack Set R1](https://github.com/kaicreator-mm/runx/issues/725#issuecomment-6569708413)
**ADS:** v4.18.0 @ `2c395c55569fe2edf3f4135f12d3d069e526d0b7`
**Owner freeze:** [#725 decision](https://github.com/kaicreator-mm/runx/issues/725#issuecomment-6569657153)

## Canonical nodes and execution order

| Task | Issue | Purpose | Direct native blockers | Concurrency |
|---|---:|---|---|---|
| SEP02-03-BASE | #759 | Qualify/integrate standalone Admin-Web shell + JSON gateway foundation from staged PR #727 → #738 → #753 | none | root, sole foundation writer |
| SEP04-A | #728 | Resources, leases, nodes, network/storage/topology | #759 | parallel lane |
| SEP04-B | #729 | Environments and executions | #759 | parallel lane |
| SEP04-C | #730 | Identity/admin; preserve Owner-amended PR #757 write set | #759 | parallel lane; exclusive amended paths |
| SEP04-D | #731 | Woodpecker/MCP/audit/reports/verification | #759 | parallel lane |
| SEP04-I | #760 | Single central route/API/navigation/CI integration writer | #728, #729, #730, #731 | serial after all four lanes |
| SEP05 | #732 | One atomic SSR-to-Admin-Web cutover | #760 | final serial cutover |

### Native edge set to materialize

```
#728 blocked_by #759
#729 blocked_by #759
#730 blocked_by #759
#731 blocked_by #759
#760 blocked_by #728, #729, #730, #731
#732 blocked_by #760
```

This is 9 direct Task edges (the four feature lanes are siblings and have no invented sibling dependencies). The transitive #759 prerequisite for #760/#732 is intentionally not duplicated.

## Write-set and single-writer controls

1. #759 owns the exact 46-path union recorded in its Task Pack; it is the only writer while the foundation is active. The staged PR #727/#738/#753 heads are candidate inputs, not PASS evidence and not retroactive Claims.
2. #728, #729 and #731 have disjoint domain module/screen/test prefixes. None may touch shared `server.ts`, `api.ts`, `main.ts`, `serve.mjs`, route inventory or Woodpecker composition.
3. #730 retains its exact Owner-approved path list from #730 comment `6569017443`. PR #757 remains its only candidate writer. Its shared-file edits are identity-only.
4. #760 is the sole central integration writer after #728–#731 are DONE and all prior claims are terminal/released. It may touch only its frozen central integration allowlist. It must not implement domain business logic.
5. #732 owns the final cutover only after #760 is DONE; no earlier task may delete SSR presentation.

## Readiness and execution policy

- #759 is the only root and may be evaluated first for READY.
- #728–#731 remain non-dispatchable until #759 is DONE and its integrated exact base is current.
- #760 remains non-dispatchable until all four SEP04 lanes are DONE and #730's exclusive claim has terminated.
- #732 remains non-dispatchable until #760 is DONE.
- Every Builder requires current Task Pack, exact-base JIT Execution Pack, current §29.1 Assurance Plan, all native dependency readbacks, authority/write-set checks and an accepted ADS v4.18 `DISPATCH_CLAIMED` before source mutation.
- Review is required and independent for each exact PR HEAD. Node>=24 syntax/AST + backend/frontend typecheck must pass before any self-hosted Woodpecker run. CI must be exact-SHA SUCCESS; no GitHub Actions.
- Local Agent remains final real browser/host E3 only. No Inbox #642, main merge, early SSR deletion, deployment, cloud/paid/production effects.

## Materialization status

`SEP01_PRODUCT_L2=OWNER_APPROVED_FROZEN`
`TASK_PACK_SET=RECORDED`
`DAG_PLAN=RECORDED`
`NATIVE_GITHUB_BLOCKED_BY_EDGES=READBACK_EMPTY; 9 WRITES STILL PENDING`
`JIT_EXECUTION_PACKS=NOT_YET_CREATED`
`CURRENT_ASSURANCE_PLAN=NOT_YET_BOUND`
`ACCEPTED_BUILDER_CLAIMS=NONE`

As of 2026-11-02, GET readback for blocked_by on #728/#729/#730/#731/#732/#759/#760 returned empty arrays. The nine native edge writes are still pending; the connected GitHub surface available in this session exposes dependency readback but no dependency-write action. This comment records the frozen planning graph only. It does not substitute for GitHub-native Issue Dependencies, JIT packs, currentness or accepted Claims.