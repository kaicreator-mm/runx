# T01 (#263) Rescue r2 evidence — 2026-10-10

Rescue owner: session `zcode-r2-t01-20261010`, worktree `C:\xDev\kAiCreator\runx\runx-i263-r2`,
branch `task/v0.5.1-t01-263` (existing PR #266, append-only). Addresses Controller
review disposition on PR review 5478841548 (P1=2, P2=1) against HEAD `70b755f`.

## HEADs / trees

- Pre-fix HEAD: `70b755f7db4afc8de9b223634b76a97417ff9d96` (tree `e4f41a9827515a89793ae8e6b47fa506aaf2d6ac`)
- Code-fix commit: `17bb46fe7ebe60219714a09595ac0216ef164792` (`fix(v0.5.1): fail-closed tenant freshness provenance and tenant:null rejection (T01, #263)`)
- Evidence commit: the commit adding this `r2-20261010/` directory (see `git log`); PR HEAD = evidence commit.

## Changed paths (70b755f..HEAD)

- `packages/cli/src/config.ts` — P1-271-01 + P2-271-03 implementation
- `packages/cli/test/tenant-config.test.ts` — 3 new fail-first tests (14 tenant-config tests total)
- `verify/v0.5.1-t01/.gitattributes` — `* -text` so evidence bytes round-trip verbatim (no CRLF conversion)
- `verify/v0.5.1-t01/r1-20261010/SHA256SUMS` — P1-271-02 one-line correction only
- `verify/v0.5.1-t01/r2-20261010/**` — this evidence

No changes to `compose.ts`, `commands/admin.ts`, CP/Admin server, frozen S0,
`pnpm-lock.yaml`, or any other worktree.

## Fix summary

- **P1-271-01 (freshness provenance):** `resolveEffectiveTenant` fresh-default arm now
  additionally requires that the configured persistence file (`dbPath`) does NOT exist
  on disk. An existing dbPath (explicit or built-in default; content unknown, mixed,
  foreign, or legacy) is freshness UNPROVEN: returns `{kind:"unresolved"}` with a
  W01-handoff diagnostic; `requireEffectiveTenant` throws `EcfError("validation")`.
  Zero-config dev with a nonexistent dbPath remains fresh-KNOWN and keeps the
  `FRESH_DEPLOYMENT_TENANT` default. Access surface (`resolveEffectiveTenant` /
  `requireEffectiveTenant` signatures, `ECF_TENANT` env denial) unchanged.
- **P1-271-02 (evidence checksum):** the r1 `SHA256SUMS` entry for `fail-first-test.log`
  listed `85b6007e...`, which matches neither the committed blob nor any LF/CRLF
  normalization of it. The committed bytes of `fail-first-test.log` were left
  completely untouched; the entry was corrected to the SHA256 of the exact committed
  blob `10afb7175a84f642bb7cb642f68e4b53a1bb3bb36f64911ccf5023cceae6b916`
  (verified locally via `git show HEAD:verify/v0.5.1-t01/r1-20261010/fail-first-test.log | sha256sum`,
  identical to the reviewer's independent fetch-hash). Root cause of the stale entry:
  the manifest was recorded against different bytes than the finally committed log.
  `sha256sum -c SHA256SUMS` in `r1-20261010/` now reports all 5 entries OK.
  No red witness was fabricated or re-run.
- **P2-271-03 (tenant:null):** `CliConfigSchema.tenant` changed from `.nullish()` to
  `.optional()` — an explicit `tenant:null` (programmatic override or config file) is a
  typed parse rejection (`invalid ecf config`), never a silent erase of a configured
  tenant. True absence (key omitted / undefined) is unchanged.

## Commands run (all in worktree, Windows Git Bash, node v24.21.0 via fnm)

1. `pnpm install --frozen-lockfile` — exit 0; `pnpm-lock.yaml` unchanged.
2. RED (fail-first, implementation unmodified): `pnpm --filter @ecf/cli test` —
   exit 1; **3 failed / 69 passed (72 total)**. Raw output: `fail-first-test.log`.
   Failures: the 2 new freshness-UNPROVEN tests + the new tenant:null test.
3. GREEN: `pnpm --filter @ecf/cli test` — exit 0; **72 passed (72 total)**
   (10 files; includes all 11 pre-existing tenant-config tests + 3 new).
   Raw output: `green-test.log`.
4. `pnpm --filter @ecf/cli typecheck` (`tsc --noEmit -p tsconfig.json`) —
   exit 0, no errors. Raw output: `typecheck.log`.
5. `sha256sum -c SHA256SUMS` in `r1-20261010/` — all OK (after P1-271-02 correction).
6. `sha256sum -c SHA256SUMS` in `r2-20261010/` — all OK (after manifest written).

## Sanitization

Logs captured from local test/typecheck runs; no tokens or secrets were involved or
emitted (tenant tests inject fake secret-like strings only to assert they are absent
from diagnostics). Paths are local worktree paths.

## NOT_RUN / NOT_CLAIMED

ST-SEC01, CJ02 real E3, Hidden Validation, Release Qualification, UI browser, CI
(GitHub check-runs unset), W01 persisted Store integration. Merge is Controller-owned
after a fresh independent exact-head review; author does not merge.
