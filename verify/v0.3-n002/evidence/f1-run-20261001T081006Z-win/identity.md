# N002 production F1 — build identity (Windows build host, honest disclosure)

## Exact identities at gate time (binding evidence run)

- branch: `task/v0.3-N002-F1-production` (worktree `C:/Dev/xCode/runx-n002f1-wt`)
- base (as dispatched): `e4e376c` (pack commit, child of `f00e259` = frozen N001 consumption point)
- **HEAD at gates: `902911d566e77e332f74ddd24afeb906f6e8b0f6`**
- **tree at gates: `fa13818f2c63fc655d7c48ca11ee3dfafcf301b8`**
- commits on this branch (oldest → newest):
  1. `37bdc54` feat(network): carry the F3-proven job-gate core verbatim onto the F1 production base
  2. `21ac2f4` feat(network): N002 F1 production gate orchestrator (install/verify/admit/monitor/teardown)
  3. `acb6d6f` feat(node-agent): gate boundary in executeOne
  4. `eea3425` feat(control-plane): enforcement-bindings persistence + deterministic gate intent
  5. `74132f9` fix(network): proxy readiness probe runs node (found BY the F1-I1 real-kernel smoke)
  6. `902911d` test(network): fake kernel routes the node readiness probe
- NOT pushed. No merges, no GitHub writes. Builder does not self-review.

## Deviations from the dispatch — disclosed in full

1. **F3 core was NOT at the dispatched base.** `packages/network/src/job-gate.ts`
   does not exist at `e4e376c`/`f00e259`; the F3-proven core lives only on
   `task/v0.3-N002-network-hardgate` (tip `e171ce7`, dual 130/130 real-kernel
   R3 runs bound to `5689ec7`). Commit 1 (`37bdc54`) carries the ENTIRE
   `packages/network` delta from `e171ce7` verbatim: the staged tree was
   verified byte-identical (`git diff e171ce7 -- packages/network` empty at
   commit time) EXCEPT this base's CHORE52 per-package `vitest.config.ts`
   shim was retained (e171ce7 predates it). Within the contract write set
   (`packages/network/src/**` + tests); hash-verified:
   - `job-gate.ts` blob at HEAD = `4dcf9f30f15bfe4478162e752a6bfba995683dfc`
     = blob at `e171ce7` (BYTE-IDENTICAL, zero verifier/admission changes).
   - frozen N001 blob `54491ead5bfddf09505b2ac48d41e4fba42c6ef4` re-derived
     unchanged; no N001 contract text touched by this branch.
2. **package.json / lockfile changes** (not literally enumerated in the write
   set): mechanical workspace-dependency additions required by allowed
   imports — node-agent → `@ecf/network`, control-plane → `@ecf/network` —
   plus `pnpm-lock.yaml` sync. No package responsibilities changed.
3. **contracts change** is the single allowed additive wire type:
   `JobAssignment.gate = { topology, enforcer }` (optional, nullish; no
   semantic change to NetworkSpec/N001). Required for the runner's
   deterministic compile; committed with the runner (commit 3) because the
   runner cannot typecheck without it.
4. **F1-I1 evidence environment**: real Linux kernel via WSL2 Ubuntu
   (kernel 6.18.40.1-microsoft-standard-WSL2, root, nftables, node v24).
   REAL kernel, REAL packet drops — honestly **TEST-NET class, disposable,
   NOT real Aliyun**; real-R001-class E3 remains the mandatory successor gate
   (constraint 5) and is NOT claimed here.
5. **Runner seam choice** (dispatch asked for an explicit decision):
   `JobRunner` takes the gate boundary as an OPTIONAL constructor option so
   every pre-existing hermetic suite keeps its exact behavior (96/96
   node-agent tests untouched); the REAL entrypoint `main.ts` ALWAYS
   constructs `ProductionGateBoundary` over `GateRuntime` +
   `HostCommandExecutor` — the seam is mandatory in the real config path,
   and a gated runner additionally refuses assignments that carry no gate
   intent (fail-closed: the policy_revision could not be reproduced).
   Container backends under a gate are REFUSED before spawn (no path may
   leave the netns unentered in this pack; disclosed limitation).
6. Intermediate-head gate logs (`01–03`, `1*-focused-*.log`) are retained for
   raw-history completeness; the BINDING gate logs at the final HEAD are
   `40`–`43`, `5*-final-*.log` and `60` (see commands.tsv).

## Manifest verification

`SHA256SUMS` covers every artifact in this directory (21 entries, generated
with `find . -type f ! -name SHA256SUMS | sort | sha256sum`). The committed
git BLOB bytes are byte-identical to the hashed working-copy bytes (verified
staged-vs-working before commit). To re-verify WITHOUT line-ending noise on
a Windows checkout (root `.gitattributes` intentionally NOT touched by this
branch — contract forbids it — so no `eol=lf` attribute covers this dir,
unlike the D003/S001 evidence precedent):

    git config core.autocrlf false   # or verify from blob bytes:
    git cat-file blob HEAD:verify/v0.3-n002/evidence/f1-run-20261001T081006Z-win/<path> | sha256sum

A CRLF-converted fresh checkout will differ in line endings only; that is a
checkout artifact, not evidence tampering.

## Environment facts

- Build host: Windows 10.0.26200 x64, Git Bash, pnpm v10.15.1, Node ≥24
  (type stripping, `node:sqlite`).
- No real netns on the Windows host itself — the orchestrator is implemented
  against the injectable `GateExecutor` seam (production impl shells out to
  ip/nft; unit tests use a scripted faithful-kernel fake). The REAL-kernel
  proof is the WSL2 smoke above; the REAL-Aliyun proof is E3, downstream.
- No secrets committed; evidence contains no credential material.
- PR PASS ≠ Release PASS. Test-time PASS is not a real-environment claim.
