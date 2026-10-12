# EVIDENCE — T01 (#263) r1-20261010

- Branch: `task/v0.5.1-t01-263`
- Base: `057aaf162389152f91f13e1a49175a979bce9025` (version/v0.5.1 HEAD, INITIAL_VERSION_BASE)
- Code HEAD: `69a159f742b8379d6e33d22ab89604b9b3ad4944` (`feat(cli): effective deployment tenant bootstrap contract (T01, #263)`)
- Code tree sha: `5551dd9b5d48f997eef4aa16cf1fefa8932db2c5`
- Evidence commit: HEAD of `task/v0.5.1-t01-263` (`docs(v0.5.1): T01 run evidence r1-20261010 (#263)`; adds this directory on top of the code commit)
- Terminal status: **PASS** (task PR scope; NOT a release claim)

## Changed files (`git diff --name-status 057aaf1..<evidence HEAD>`)

```
M	packages/cli/src/config.ts
A	packages/cli/test/tenant-config.test.ts
A	verify/v0.5.1-t01/r1-20261010/fail-first-test.log
A	verify/v0.5.1-t01/r1-20261010/green-test.log
A	verify/v0.5.1-t01/r1-20261010/typecheck.log
A	verify/v0.5.1-t01/r1-20261010/RUN-LOG.md
A	verify/v0.5.1-t01/r1-20261010/EVIDENCE.md
A	verify/v0.5.1-t01/r1-20261010/SHA256SUMS
```

## Blob SHAs of touched source/test files (at HEAD)

- `packages/cli/src/config.ts` = `fd0d346d73b3a1a09430296e4dc77131a766483f`
- `packages/cli/test/tenant-config.test.ts` = `0ab6e8f358a5a5e852da92f291f2cf25ce97308e`

## Contract implemented (CLI-owned slice of T01)

- `DeploymentTenantSchema` + `config.tenant`: explicit owner-specified
  deployment-effective tenant; validated (trim, non-empty, <=128, no control
  chars, no `/`, not `.`/`..`). Config-file/programmatic only.
- `envOverrides` fail-closed: any `ECF_TENANT` presence (even empty) throws
  `EcfError("validation", ...)` — no admin-supplied tenant switch via env.
- `resolveEffectiveTenant(config, source)` → `configured` | `fresh-default`
  (only zero-config fresh dev: no config file + built-in `deployment "dev"`;
  default `"default"` matches @ecf/contracts historical single-tenant default)
  | `unresolved` fail-closed diagnostic requiring CP/Admin authoritative
  resolution (quarantine/deny or explicit authenticated migration; never
  silent retag/coalesce; never an arbitrary/first historical tenant).
- `requireEffectiveTenant` throws the diagnostic; messages embed no secrets.
- W01 binding: exported `EffectiveTenantResolution` type + both functions +
  `FRESH_DEPLOYMENT_TENANT`.

## Explicit negative results

- Deployment ID is never used as tenant: file `{deployment:"acme"}` without
  tenant resolves `unresolved` (tested; reason does not contain the name).
- No env tenant switch: `ECF_TENANT` any-value denied (tested).
- No silent default for configured deployments without tenant (file or
  programmatic deployment identity → `unresolved`, `requireEffectiveTenant`
  throws) (tested).
- No secret leakage: agentSecret/adminToken synthetic values asserted absent
  from resolutions, diagnostics and warnings (tested).
- Legacy mixed-row handling is NOT executable from CLI-only config by design:
  the `unresolved` contract delegates to CP/Admin (W01+); no speculative DB
  migration was implemented (per Failure Handling).

## Unproven E3

- End-to-end composition admission negatives (real CP/Admin tenant binding)
  belong to W01; this pack proves the CLI bootstrap contract only.
- `pnpm install` reported "Ignored build scripts: @alicloud/openapi-core"
  (pnpm default policy); no build scripts were needed for test/typecheck.
