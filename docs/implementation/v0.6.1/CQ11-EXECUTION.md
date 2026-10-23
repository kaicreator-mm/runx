# CQ11 v0.6.1 — Integrated Qualification Execution Pack

Status: PREPARATION / NOT_RUN. This is the one authorized CQ11 final leaf, not a release approval.
Native issue: #576; parent #559; predecessors: #575 CLOSED; integration target version/v0.6.1.
JIT integrated candidate SHA: b0645163dad5555054331220a72058c828f44cdd. Never substitute branch name for a 40-character tested SHA.
Effective ADS fixed version: 4.14.0@584512e8566408bed479192753c12a036309d277. ADS #1241 Web-first/remaining-only.

## 1. Gate/authority decisions

| Gate | Proof required | Initial decision |
|---|---|---|
| Currentness / hygiene | commit AND tree, clean nonroot Linux checkout, Node24/pnpm exact, env and exits | NOT_RUN |
| Full regression | pnpm -r typecheck, pnpm test, scoped required opt-in file-backed profiles and exact skips | NOT_RUN |
| Critical journeys | cross-tenant, Store/CAS, Environment effect fence, observer partial, Admin roles, SSH/service negative tuples | NOT_RUN |
| Performance | real indexed SQLite 100/1000/10000, Admin same-process p95 under 1k/10k scan, /reports, HTTP deadline and socket cleanup, comparable raw samples | PARTIAL_CQ10_EVIDENCE_ONLY |
| Hidden Validation | apply any genuinely required pinned hidden pack to exact candidate, not guessed SHA or untrusted external code | NOT_RUN / confirm availability |
| Source-only deliverable | double deterministic allowlisted archive, checksum verification and secret scan; frozen new-prefix install; CLI/CP/Admin boot | NOT_RUN |
| Upgrade / rollback | external SQLite/artifacts/creds, offline DB backup, old-source reopen, no double-active/silent SQL downgrade, old pointer restoration | NOT_RUN |
| Independent final review | separate reviewer exact candidate SHA, F1/F2 source+real-host evidence + P0/P1/P2 and PASS/BLOCK | NOT_RUN |
| QUALITY_CLOSURE | product source regression and required technical checks pass; evidence owner verifies | NOT_RUN |
| CAPABILITY_QUALIFICATION | each capability tuple must be independently evidenced or NOT_QUALIFIED_DISABLED | NOT_RUN |
| RELEASE_VERDICT | controller issues exact-SHA/tag/main decision; no inherited HOLD bypass | HOLD |

## 2. Current known source/host facts (must keep SHA scoped)

- CQ07B #572 PR #597 integrated into version; R7 candidate real Node24 23/23 and 38/38 security probes PASS, independent R-ARCH-ADMIN PASS; R7 findings P2 over-redaction explicitly tolerated. Those were task-level, not current CQ11 integrated release gates.
- CQ10 #575 PR #598 integrated at b0645163dad5555054331220a72058c828f44cdd. Node built-in quality 13/13, real FS10k/Admin CP HTTP, matched real SQLite repaired fixture 9/9 PASS; measured indexed path p50/p95, no product source-performance improvement claimed.
- Existing CQ10 graph shows 2 potential SCC cycle groups and alias/dynamic unresolved PARTIAL_UNKNOWN. These are STATIC findings. CQ11 must classify actual runtime loops/package dependency qualification rather than assuming no new runtime cycles.
- v0.6 inherited open issues checked: #535 SSH active session revoke, #536 Service RUNNING intent, #537 STOP receipt, #538 agent RUNNING proof, #539 cleanup, #552 exact-SHA focused qualification, #554 real systemd live-session host validation. Whether they block complete v0.6.1 QUALITY vs particular CAPABILITY requires documented disposition; no default auto-close and no automatic PASS from v0.6.1 refactors.

## 3. Local nonroot validation — fail fast then expensive, preserve original outputs

Before all execution: use a dedicated disposable Linux host/prefix and an exact detached clean checkout of b0645163dad5555054331220a72058c828f44cdd. Nonroot uid != 0, Node24.21.0, pnpm10.15.1. Snapshot current version git SHA and tree, independent PR's source SHA, kernel, FS, CPU, host config, env allowlist. No production DB/agent/services.
1. Frozen install: pnpm install --frozen-lockfile; pnpm -r typecheck. Record commands and exit 0; stop on any failure.
2. pnpm test / real full package suite. Show pass/fail/skip counts, failures untruncated after redaction, environment excludes/waivers. Do NOT convert missing tests to PASS.
3. Scoped opt-in file-backed Environment SQLite and OCI resolver/Store authority, Admin permission/control-plane, SSH/S3/Service enabled-profile integration as applicable. A required gate without host capabilities is NOT_RUN/BLOCKED, not NOT_APPLICABLE by convenience.
4. Critical journeys from VALIDATION.md: same tenant vs foreign/unknown, CAS loser zero side effects, no replay after ambiguous mutation, auth-before-storage IO, report field-name/regex escape secrets, partial/unavailable never 'healthy zero', network refusal/timeout, Service/SSH fencing tuple. Capture exact tests and exits.
5. Comparable actual SQLite (100, 1000, 10000) and local FS/storage (1k/10k, role p95 during same-process scan), source-aligned baseline/final if available, raw per-sample timings, p50/p95, index PLAN and size, no invented speedup. CQ10 historical selected measurements may be referenced if exact product bytes/host profiles match, but don't claim release suite executed.
6. Honest Admin/CP socket probes: 200/400/unauthorized, delayed headers/body and 30 s request-wide default, mutation sends once, final state/outcome UNKNOWN on timeout, no unhandled late effects. Mark real public/native/netns capability disabled when unqualified.

## 4. Source-only install/upgrade/rollback rehearsal (local, disposable)

Run reference docs/implementation/v0.6/SOURCE-DEPLOY-RUNBOOK-v0.6.md as candidate runbook, not a previously approved release. Operator explicitly accepts source-only model (no MSI/DEB/Docker image/auto-updater commitment).
- Build allowlisted Git source archive twice from the exact reviewed commit; compare digests and entry paths. Current runbook allowlist is package.json, pnpm-lock.yaml, pnpm-workspace.yaml, tsconfig.base.json, vitest.config.ts, vitest.shared.ts, packages, README.md. Review dependency closure of source archive before accepting. Do NOT blindly git archive all or leak .git, .env, node_modules, secrets/verify artifacts.
- In a fresh isolated prefix, verify hash/lockfile and extract into immutable releases/<SHA>, install frozen, typecheck, node packages/cli/src/main.ts --help, boot CP/Admin nonroot on local-only ports and verify auth/health. Record exits, and never silently enable Docker/provider/NFS/Ingress.
- Keep persist SQLite/WAL, artifacts and credential refs OUTSIDE releases. Create legal old-source test data under a single operator-controlled old DB, stop old processes, checkpoint/backup offline, select new source while stopped, verify compatible reopen/worker behavior.
- Verify old-source reopen using the same DB only if schema compatible; on mismatch refuse downgrade and restore consistent offline backup, never delete/migrate backward. Inject failed-new-source health, stop effects and restore the old symlink; check single-active owner and no automatic repeated external effect. Source pointer rollback does NOT roll back infrastructure/provider effects.
- Scan archive for forbidden sensitive paths/material, capture SHA256 of two archives and lockfile, complete cleanup census before/after (disposable dirs/processes/ports only), no changes to users' shared production or Windows machine.

## 4A. Source archive shell preflight — WEB-observed runbook hazards (CQ11 R1)

Treat the v0.6 SOURCE-DEPLOY-RUNBOOK as a candidate reference, **not** a verbatim safety-certified shell script. Two demonstrated issues need a harmless local procedure correction before any host rehearsal:

1. Under `set -euo pipefail`, `tar -tzf "$ARCHIVE" | head -30` can exit **141/SIGPIPE** whenever `head` exits before `tar` finishes enumerating many entries. This is a presentation-only pipeline failure, not proof the package is corrupt. WEB Linux shell reproduction with a temporary tar containing 1,500 entries exited 141. **Never ignore pipeline failures blanketly**; instead complete the whole archive listing to a bounded disposable evidence file, then preview it in a separate command.
2. `mkdir -p out` inside an audited source worktree writes **untracked `out/` artifacts** (the current .gitignore does NOT ignore `out/`). It breaks the contract that the exact candidate stays clean before AND after qualification and may contaminate subsequent observations. Keep staging/output entirely outside the source checkout, in a newly created temporary directory, with a cleanup census.

Safe local-source-only substitute (use disposable isolated prefix, no prod data, and quote variables):

```bash
set -euo pipefail
REV='<EXACT_CURRENT_40_HEX_PR_SHA>'
test "$(git rev-parse HEAD)" = "$REV"
test -z "$(git status --porcelain)"
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/runx-cq11-archive.XXXXXXXX")
# STAGE is outside the version-controlled checkout; record it for cleanup.
for sample in 1 2; do
  git archive --format=tar --prefix='runx/' "$REV" -- \
    package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json \
    vitest.config.ts vitest.shared.ts packages README.md |
    gzip -n > "$STAGE/runx-source-$sample.tar.gz"
  tar -tzf "$STAGE/runx-source-$sample.tar.gz" > "$STAGE/entries-$sample.txt"
  sha256sum "$STAGE/runx-source-$sample.tar.gz"
done
cmp -s "$STAGE/runx-source-1.tar.gz" "$STAGE/runx-source-2.tar.gz"
cmp -s "$STAGE/entries-1.txt" "$STAGE/entries-2.txt"
head -n 30 "$STAGE/entries-1.txt"   # no tar|head SIGPIPE
test -z "$(git status --porcelain)"
# Archive/lock digests and entry manifest must be captured before deleting STAGE.
# Remove only that dedicated STAGE after evidence transfer, then record clean census.
```

This is a rehearsal-only wrapper; it does NOT change the frozen source-archive allowlist, approve a new installer, or authorize deletion of any shared files. Verify all required runtime/config dependencies are present and no sensitive fixture is embedded before a PACKAGE PASS. Failed archive digest, install, old-source reopen or rollback must remain BLOCKED and stop release.

## 5. Evidence writeback and adjudication

Post to #576: source full SHA/tree, exact commands/exits, full test and skip counts, raw measurement links/summary, host/FS/uid, archive digests/contents, package/rollback tuple, critical journeys, P0/P1/P2, unknown/NOT_RUN and cleanup evidence. Any unresolved actual P1/P0 makes QUALITY_CLOSURE BLOCK; source fix requires separately scoped Builder write authority, new SHA and affected retest/review, never a Validator stealth edit.
Independent Reviewer must inspect exact candidate plus authentic Linux evidence, write PASS/BLOCK (and source bounded security). No self-approval by the Web builder or same logical reviewer. Reconcile inherited v0.6 #535–#539/#552/#554 explicitly for CAPABILITY_QUALIFICATION and RELEASE_VERDICT; default Release HOLD.
Only after true pass of all applicable required gates may controller consider merging version/v0.6.1 to main, tag, baseline and final release. Completion of CQ11 issue itself is not evidence of capability/public deployment qualification.
