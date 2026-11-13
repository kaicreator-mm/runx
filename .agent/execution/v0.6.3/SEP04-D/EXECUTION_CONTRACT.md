# SEP04-D — Execution Contract

Task Issue: #731
Frozen Task Pack: kaicreator-mm/runx#725@6569708413#SEP04-D (set blob 7bab1ad79293d65ed9b82c3023dcced43d3f4d14)
Frozen integration base: `version/v0.6.3@a31068044bf46261315314d35e54a6000a9fb964`
JIT branch: `task/v0.6.3-sep04-d-r1`
Execution Pack: `.agent/execution/v0.6.3/SEP04-D/`
Assurance Plan: `.agent/execution/v0.6.3/SEP04-D/ASSURANCE_PLAN.json` (currentness CURRENT)

## Goal
Complete standalone integrations/diagnostics parity for Woodpecker, MCP, audit, reports and verification using authoritative backend capability and status.

## Allowed write set
- `packages/admin/src/api-v2/integrations/**`
- `packages/admin-web/src/screens/integrations/**`
- `packages/admin/test/admin-web-integrations*.test.ts`
- `packages/admin-web/test/integrations*.test.ts`

## Forbidden
- Any path outside the exact allowed set or any other SEP04 Task's paths.
- server.ts, api.ts, main.ts, serve.mjs, shared navigation, route inventory, central CI composition or auth/CP composition.
- SSR deletion, main/release/tag, production deployment/configuration, GitHub Actions, paid APIs/models, live cloud/provider/scaler/SSH/Host effects.
- Secret reflection, duplicate auth/CP authority, browser-to-CP direct calls, fabricated healthy/zero status or unapproved mutation.

## Acceptance
- Woodpecker settings/scaler controls are server-role-gated, audited, confirmed and preserve secrets as write-only.
- MCP capability/status is read from authoritative registered sources and never fabricated.
- Audit/report/verification is read-only unless an explicitly authorized diagnostic action exists.
- Report paths and rendered content are traversal/XSS safe; provenance/freshness is visible.
- Unknown/unavailable is not healthy/zero; malformed/foreign/CSRF/role/secret-leak negatives produce zero unauthorized effect.

## Execution authority
- #759 is DONE and integrated at a31068044bf46261315314d35e54a6000a9fb964; this Task has its own current JIT Execution Pack, Assurance Plan and LOCAL_BUILDER Dispatch.
- Owner update #725@6587095478 permits Local Agent Builder/Repairer roles. Dispatch profile is LOCAL_BUILDER / execution_environment LOCAL.
- Before source mutation, read back Issue/dependencies/Task Pack/Execution Pack/Assurance Plan/Dispatch/branch head and verify PACK_CURRENT and exact base; publish schema-valid DISPATCH_CLAIMED with self-declared operator/session attribution.
- One active writer for this Task/branch; separate worktree from sibling tasks.
- Node>=24 AST/syntax + backend/frontend typecheck preflight EXIT=0 before any CI; then focused tests, full package tests and build. CI only after independent Review PASS on the exact candidate SHA.
- Record exact SHA, paths, commands/exit codes, evidence, PR, Review, Woodpecker build and findings on #731/PR.

No main merge, release, SSR cutover, deployment, cloud/provider/scaler/SSH/Host effects, paid API or GitHub Actions.
