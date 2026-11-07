# SEP05 — Independent exact-SHA Review checklist

- Reconstruct SEP05 scope from #732, frozen Task Pack #725@6569708413#SEP05, DAG #725@6569718591 and Owner freeze #725@6569657153.
- Verify current integration base, branch ancestry, all native dependencies and current Assurance Plan binding; Build #331 FAILURE must remain visible as a separate version gate.
- Verify exactly the frozen SEP05 write set; no CP/provider/CLI/api-v2/release-workflow/production or other Task path drift.
- Reconcile all 98 legacy verb/path routes exactly once to the four permitted dispositions; owner-approved retirement must have a concrete Owner record.
- Verify root/login and direct deep links refresh into the standalone Admin-Web shell; no legacy SSR presentation remains mounted after cutover.
- Verify /api/** is JSON-only, including unknown paths; it must never return SPA index.html.
- Verify AdminStore, session, LoginGuard, RBAC, CSRF, effective tenant, CP authority, audit, secret redaction, idempotency and async-state truth.
- Verify Job-from-Revision uses the existing signed API002-backed endpoint and READY publication; browser cannot select image/digest/tenant/role or claim terminal success.
- Verify image build/bake and dev-only controls are not silently removed; deterministic tests use fakes and have zero live effects.
- Verify all 98 existing behavioral/security oracles remain unchanged and pass; successor route inventory/no-orphan tests are exact.
- Verify Node>=24 syntax/AST, both typechecks, focused/full suites/build and Woodpecker all bind to the same exact candidate SHA.
- Verify final local browser E3 is separate from Builder and exact SHA; unexecuted evidence remains NOT_RUN.
- Report P0/P1/P2/P3 and PASS/BLOCK. Review does not authorize merge, main, release, tag, deployment or external effects.
