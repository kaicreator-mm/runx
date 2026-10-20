# CQ01 — pinned source reconnaissance and future implementation map

**Preparation source: `60c442f9cf4e897e16965ba867303ea2f1cae42c` (tree `5652f96bb818b8c36281856d7da48fbc2b1f5a28`), NOT_ADMITTED, no implementation.** Frozen Task Pack [CQ01](https://github.com/kaicreator-mm/runx/blob/08d23d732db490fb3e9dd5682059803237be20ca/docs/implementation/v0.6.1/TASK-PACKS.md?plain=1#L48-L53) and [#561](https://github.com/kaicreator-mm/runx/issues/561) are authoritative. Blob identities below are the *read* anchors; at implementation re-read the full current source.

| Exact source at preparation base | Obligation / boundary |
|---|---|
| `package.json (blob db9e46fd0dadb763cbbc44a388aad6b59360651c)` | Current/historical entrypoints distinguish source code, historic v0.6 qualified tuples and proposed v0.6.1 work; never inherit release PASS. |
| `pnpm-workspace.yaml (blob dee51e928d8abc3063b11689792bba48750eb708)` | Verify actual Node >=24, pnpm@10.15.1, workspace packages/* and root pnpm typecheck/test scripts against pinned manifest; published commands must have corresponding source. |
| `docs/implementation/v0.6.1/TASK-PACKS.md (blob pinned at planning merge)` | Publish four-column configuration / observed health / qualification / support matrix with unknown, unqualified, blocked and not-run states kept distinct; Native/NFS/external ingress are NOT promoted. |
| `AGENTS.md and .dev-standard/PROJECT_OVERRIDES.md (live source)` | Document intended CQ07 deployment-admin-only storage aggregate and unchanged report role rules; document CQ09 timeout means mutation outcome UNKNOWN and no blind retry, labeling changes as planned until implemented. |

## Owner/read/write direction
- Current source commands: root `package.json`: Node >=24, pnpm@10.15.1, `pnpm typecheck` => `pnpm -r typecheck`, `pnpm test` => `vitest run`; workspace `packages/*`. Treat availability/run results separately.
- Existing docs/AGENTS/overrides have historical v0.3–v0.6 guidance. CQ01 should name one current entrypoint, label each historical/version-planned link and use the four-column support matrix: configuration | observed health | qualification evidence | actual support.
- Unsupported, restricted, blocked-missing-evidence Native/NFS/real ingress must not inherit a healthy local test. CQ07 prospective deployment-wide storage aggregate is authenticated deployment-admin-only; existing report authorization remains; CQ09 mutation timeouts expose outcome unknown and prevent blind retry.
- Shared `AGENTS.md` and `.dev-standard/PROJECT_OVERRIDES.md` are material source for Store/Admin; when CQ01 modifies them, compare material drift and rebind/review siblings. Preferred integration: CQ01 docs PR may be authored concurrently but is **merged last** after Store/Admin or controller explicitly revalidates and rebinds affected packs.


## Bounded negative obligations
- **T01 / source-doc:** Read root package.json and pnpm-workspace.yaml; every documented runtime/package-manager command resolves to an existing script/path. Oracle: Node >=24, pnpm 10.15.1 and packages/* are represented without assumed install results.
- **T02 / links:** Check all relative links and every referenced version file exists at exact candidate source. Oracle: No obsolete absent PRD/Task prompts presented as current truth.
- **T03 / matrix:** Review config, health, qualification, support in four separate columns. Oracle: An unhealthy/unconfigured capability is not reclassified as qualified; Native/NFS/ingress remain restricted.
- **T04 / security-doc:** Check CQ07/CQ09 text against frozen Pack and current-vs-future labels. Oracle: Admin-only storage-wide summary, original report authorization, mutation UNKNOWN/no auto retry.
- **T05 / material:** Compare AGENTS/PROJECT_OVERRIDES changes to sibling candidate material_paths. Oracle: Controller rebinds affected active packs or merges CQ01 last; no silent stale acceptance.

There is no implementation branch, local test execution, or validation evidence from this preparation artifact. Paths added here belong only to `.agent/execution/CQ01/` until the controller admits a later work item.
