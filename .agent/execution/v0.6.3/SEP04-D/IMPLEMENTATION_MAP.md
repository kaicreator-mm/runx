# SEP04-D — Exact-base implementation map

Base: `a31068044bf46261315314d35e54a6000a9fb964`
- Create integration API registrar/modules only under packages/admin/src/api-v2/integrations/; keep server.ts central registration for #760.
- Create integrations/diagnostics screens only under packages/admin-web/src/screens/integrations/; keep shared navigation/main.ts and api.ts composition for #760.
- Use existing admin-web-ci.ts, admin-web-ssh.ts, diagnostics-routes.ts, woodpecker-routes.ts, inspection/local-reports.ts and inspection/local-storage.ts as source patterns.
- MCP capability/status must be read from actual registered capability/health sources; never infer availability from package presence or configuration alone.
- Keep report and verification reads bounded, read-only and provenance-bound; any mutation/diagnostic action must already be explicitly authorized by an existing server contract.
- Preserve write-only secret handling, audit, explicit confirmation and truthful UNKNOWN/unavailable projections.
