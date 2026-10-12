# verify/v0.5.1-k01 — K01 (#274) evidence

One-concern implementation: atomic successor Job/Revision admission
(`Store.claimJobWithReference`, L2 §8 A03) + DISABLED successor reference
release (L2 §9 D-REF-01) + additive `job_revision_bindings` table.

Read `REPORT-k01.md` first. `SHA256SUMS` covers every file in this directory.

## Reproduce (Windows, Node 24 via fnm, pnpm workspace)

```bash
cd packages/control-plane
pnpm exec vitest run test/jobs-revision-binding.test.ts   # K01: 25 pass + 1 expected fail (T26 gate)
pnpm exec vitest run                                      # full control-plane regression
pnpm exec vitest run test/store-single-active.test.ts     # D003 (needs the fixture fix in this branch)
cd ../contracts && pnpm test                              # 287 pass
cd .. && pnpm -r typecheck                                # all packages Done

# P2-C01-01 probe (documents the BLOCKED merge gate against the BASE contract):
cd packages/contracts
node --experimental-strip-types ../../verify/v0.5.1-k01/raw/p2-c01-01-proto-probe.ts
# → prints the silent-drop fingerprint equality (see raw/p2-c01-01-proto-probe.txt)
```

## Merge gate

`P2-C01-01=BLOCKED_SOURCE_BACKED` — a small C01 contract corrective PR is
required before K01 integration/merge. `K01-T26` (`it.fails`) is the
executable gate: it turns RED the moment C01 behavior changes.
