# VAL001-1 — LOCAL BUILD identity + gate record (run val001-1-fix-20261001T125544Z-win)

Honest scope: LOCAL builder repair of the single VAL001-1 defect + LOCAL
gates + a LOCAL real-nft probe. This bundle is NOT Release/VAL001 evidence
and does NOT replace the required FULL real-instance re-validation (Sections
P + C + N on a fresh I001 worker, nft 1.1.1) that the VAL001 packet
(val001-20261001T121927Z, decision FAIL) requires after repair. Task-level
PASS ≠ version Release PASS.

## Defect being repaired (authority: #45 comment 5931824979)

`packages/node-agent/src/host-provision.ts` built the MASQUERADE add argv
with the comment value as the BARE token `ecf:job-nat`. nft's
non-interactive parser requires a literally-quoted string token; on real
nftables 1.1.1 (I001 worker image) the add failed rc=1 with
`Error: syntax error, unexpected colon, expecting end of file or newline or
semicolon`, so a fresh worker could NEVER converge (fail-closed held; no
insecure admission). Same bug class as the N002 E3-1 kill-switch quoting
(c4e01cc). Detection/readback/idempotency were already correct (VAL001
raw/32: with the rule present out-of-band, product verify() → ok:true,
ensureProvisioned() → already-forwarding/already-present).

## Exact identities at gate time

- dispatch: VAL001-1 bounded defect repair (Version Controller,
  operator-authorized subagent builder, 2026-10-01). LOCAL BUILDER role:
  no push, no merge, no GitHub writes, no self-review.
- repository/worktree: `C:/Dev/xCode/runx-val001fix-wt`, branch
  `task/v0.3-VAL001-1-repair`.
- base (the validated candidate that FAILED VAL001):
  `794e6e1d5f144d30a2e0a4df1ec4159304015c49`
  (Merge pull request #100 from kaicreator-mm/task/v0.3-INT001-convergence).
- REPAIR HEAD at gate time: `cafa06243fe5c30a89107218ed405652713a349a`
  (= 794e6e1 + exactly ONE production commit; tree
  `1f18e8040abbb7760aa490a4684f8571427f99ab`). This bundle is committed
  AFTER the gates in a separate evidence-only commit; the gate commands ran
  with the working tree whose tracked content is byte-identical to cafa062.
- toolchain: node v26.8.1, pnpm 10.15.1 (matches `packageManager` pin),
  Windows win32 10.0.26200 x64, Git Bash; real-nft probe host: WSL2 Ubuntu,
  nftables v1.1.6, kernel 6.18.40.1-microsoft-standard-WSL2 (NOT the I001
  image's nft 1.1.1 — see Version disclosure below).

## The fix (exact argv shape)

- BEFORE (base 794e6e1, defect): `["nft","add","rule","ip","ecf_nat",
  "postrouting","ip","saddr","10.221.0.0/16","oifname","!=","lo",
  "masquerade","comment","ecf:job-nat"]` — bare token, rc=1 on real nft.
- AFTER (cafa062): identical EXCEPT the last element, which now CARRIES the
  double-quote characters: `"\"ecf:job-nat\""` (a single 13-char argv
  element `"ecf:job-nat"`), produced by the new exported `nftQuoted()`
  helper (idempotent for already-quoted values; refuses quote/backslash
  values that would need escaping beyond the repo idiom). This mirrors the
  repo-wide nft comment idiom (`comment "ecf:…"` embedded quotes in
  @ecf/network gate-runtime.ts/gate-watchdog.ts kill-switch rules,
  job-gate.ts budget rules). nft then stores the UNQUOTED `ecf:job-nat`,
  which the existing exact-equality `nft -j` readback detector
  (`masqueradeRulePresent`) matches.
- Same-class audit of EVERY other nft/ip argv in host-provision.ts
  (scope-limited to this file): `["nft","-f","-"]` skeleton ruleset (no
  colon-bearing string tokens; symbolic priority `srcnat`), the read-only
  `["nft","-j","list","table","ip",NAT_TABLE]`, both sysctl argvs and the
  `sh -c` persistence write (single-quoted path, correct shell quoting) —
  no other token in the defect class. No other file touched.

## Test-seam strengthening (recurrence guard)

- FakeHost now models nft's STRICT non-interactive parser: a `nft add rule`
  argv must equal `EXPECTED_MASQ_ADD_ARGV` byte-for-byte (length AND every
  element, including the literal quotes); any drift is rejected rc=1 —
  `syntax error, unexpected colon` for an unquoted colon-bearing token — so
  a regression fails convergence in EVERY provisioning test, not just the
  new one. The fake records the STORED (unquoted) comment, modeling live
  `nft -j` JSON.
- New tests: (1) byte-exact add-argv assertion including
  `'"ecf:job-nat"'` (FAILS on the old source), (2) the OLD unquoted argv is
  rejected like real nft and stores nothing, (3) `nftQuoted` unit test
  (wrap/idempotent/refuse).
- Mutation check (raw/03c): with the BASE 794e6e1 host-provision.ts swapped
  in under the strengthened tests, the suite FAILS (vitest exit 1) — the
  exact-argv test AND the pre-existing convergence tests — proving the seam
  can no longer pass the defect silently. Fix restored; no residue.

## Version disclosure (real-nft probe)

- The probe ran on LOCAL WSL2 with nftables **v1.1.6** /
  kernel 6.18.40.1-microsoft-standard-WSL2 — NOT the I001 worker image's
  nftables **1.1.1**. Results: OLD argv rc=1 with the EXACT VAL001 FAIL
  signature (byte-identical error text, raw/05); NEW argv rc=0; live
  `nft -j` readback lists the rule with `"comment": "ecf:job-nat"` stored
  unquoted (the detector-accepted form); table cleanup rc=0 (only
  `ip ecf_nat` was ever touched). The 1.1.6 behavior for both shapes is
  consistent with the 1.1.1 on-instance attribution (VAL001 packet raw/31:
  exact product form rc=1, quoted form rc=0), but a fresh-instance FULL
  re-validation on the I001 image (nft 1.1.1) remains REQUIRED before any
  Release claim.

## Gates at repair HEAD cafa062 (all exit 0)

- `pnpm install --frozen-lockfile` → 0 (raw/01)
- `pnpm typecheck` (workspace -r) → 0 (raw/02)
- focused: `pnpm --filter @ecf/node-agent test` → 0, 12 files / 127 tests
  (raw/03); verbose host-provision run: 1 file / 19 tests, all three
  VAL001-1 regression tests pass (raw/03b)
- full: `pnpm test` → 0, 81 files / 1018 tests (raw/04; baseline at
  794e6e1 was 81 files / 1015 tests — +3 = the new VAL001-1 tests)
- mutation check against base source → vitest exit 1 AS DESIGNED (raw/03c)

## Write set (vs repair mandate — no deviations)

- `packages/node-agent/src/host-provision.ts` (+31/-1): quoted comment argv
  via `nftQuoted()`; no other argv changed; no gate-core files touched.
- `packages/node-agent/test/host-provision.test.ts` (+107/-4): strict
  parser FakeHost + VAL001-1 regression block.
- `verify/v0.3-val001/evidence/val001-1-fix-20261001T125544Z-win/` (this
  bundle; evidence-only commit).
- Incidental non-change: the full vitest run touched
  `packages/network/test/__snapshots__/gateway-config.test.ts.snap` with
  pure EOL churn (empty textual diff, CRLF normalization warning only);
  restored to HEAD before the repair commit — NOT in the write set.
