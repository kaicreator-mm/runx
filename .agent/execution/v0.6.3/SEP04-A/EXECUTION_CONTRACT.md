# SEP04-A — Execution Contract

Task Issue: #728
Frozen Task Pack: kaicreator-mm/runx#725@6569708413#SEP04-A (blob 7bab1ad79293d65ed9b82c3023dcced43d3f4d14)
Frozen integration base: `version/v0.6.3@a31068044bf46261315314d35e54a6000a9fb964`
JIT branch: `task/v0.6.3-sep04-a-r1`
Execution Pack: `.agent/execution/v0.6.3/SEP04-A/`
Assurance Plan: `.agent/execution/v0.6.3/SEP04-A/ASSURANCE_PLAN.json` (runx-v063-sep04-a-assurance-a3106804-r1, currentness CURRENT)

## Goal
Implement tenant-pinned resource, lease, node, network/storage/topology JSON APIs and standalone Admin-Web resource screens.

## Allowed write set
- `packages/admin/src/api-v2/resources/**`
- `packages/admin-web/src/screens/resources/**`
- `packages/admin/test/admin-web-resources*.test.ts`
- `packages/admin-web/test/resources*.test.ts`

## Forbidden
- Any path outside the allowed write set above.
- Any other SEP04 Task's exclusive API/screen/test paths.
- For #728/#729/#731: `packages/admin/src/server.ts`, `packages/admin-web/src/api.ts`, `packages/admin-web/src/main.ts`, `packages/admin-web/scripts/serve.mjs`, shared nav/route inventory and Woodpecker composition.
- For #730: only the explicitly Owner-approved identity-only hunks in `server.ts`, `api.ts`, `main.ts`, `serve.mjs` and the identity-specific test/workflow entries listed in the frozen Task Pack; no broad shared-file rewrite.
- Legacy SSR deletion, main/release tags, production deployment/configuration, GitHub Actions, paid API/model calls, live cloud/provider/scaler/SSH/Host effects.
- Direct browser-to-CP/provider access, duplicate auth/CP authority, secret reflection, optimistic async success, fabricated healthy/zero state, weakening frozen route/security oracles.

## Acceptance
- Every read and mutation is server-side role/tenant/object-owner checked; lease release and SSH/WebSSH have explicit confirmation, bounded authority and audit.
- Node start/stop is not confused with Cell worker lifecycle; network/storage/topology show authoritative evidence only; unknown/partial feeds never render healthy/zero.
- Malformed, foreign-tenant, CSRF, stale and unauthorized requests produce zero unauthorized side effect.

## Execution authority and ordering
- The #759 native dependency is DONE and integrated at a31068044bf46261315314d35e54a6000a9fb964; the frozen Task Pack and current Assurance Plan bind this exact base.
- Owner update #725@6587095478 permits Local Agent Builder/Repairer/Verifier/Reviewer roles. This Dispatch is specifically `builder / LOCAL_BUILDER / LOCAL`; the Web controller remains responsible for planning, pack/dispatch integrity, exact-SHA review and integration control.
- The Builder MUST read back this Issue, native dependencies, Task Pack, Execution Pack, Assurance Plan, Dispatch and branch head; verify `PACK_CURRENT` and the exact base before claiming.
- Publish a schema-valid canonical `DISPATCH_CLAIMED` event with self-declared operator/session attribution and update the Dispatch object consistently before any source mutation. No accepted Claim = no source execution.
- One active writer for this Task/branch. Use a separate worktree; do not share a worktree with sibling Tasks.
- Node>=24 AST/syntax and backend/frontend typecheck preflight MUST exit 0 before any CI. Then focused tests, full package tests and build. CI only after independent Review PASS and only on the exact candidate SHA.
- Record commits, changed paths, test commands/exit codes, logs/artifacts, PR, exact SHA, Review, Woodpecker build ID/result and remaining findings on this Issue/PR.
- Any out-of-scope change or material architecture contradiction stops this Task and is routed to Owner; independent lanes continue.

## Local execution boundary
Deterministic source/tests/build only. Do not trigger live provider, cloud, scaler, SSH, Host, production or paid API effects. Local Builder may use Node>=24 and the existing self-hosted CI tooling, but no environment result may be inferred or fabricated.
