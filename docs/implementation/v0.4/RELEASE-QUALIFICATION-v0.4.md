# v0.4 Release Qualification Record — C001

Controller: `zcode-kimi-ctrl-runx-v04` under Issue #195 (Program Controller authority).
Frozen release candidate: **v0.4-rc1 = `version/v0.4.0@89f9331149e04836a584bbb1d52fcdbe30e05699`** (tree `00d7682ee66ee4b3b903208ce250e28af0d60942` per the validator's host.txt), frozen at #132 comment 6036436675 after the VAL001 successor full-matrix PASS.

## 1. Gate matrix (every authority-required gate, exact identity, truthful verdict)

| Gate | Identity | Verdict |
|---|---|---|
| Task implementation #112–#130 | merged through `version/v0.4.0`; per-task terminal records on their issues | PASS (all concerns; follow-ups #196/#199/#200/#212/#214/#217/#220/#222/#225/#227/#228/#230/#234 all merged and closed) |
| Composition reachability | #220 (G1–G5+R2) @ `615f15fd`, #225 @ `11c58e0c`, #228 @ `3b4f329c`, #230 @ `0e4a53c` | PASS (production composition paths proven per seam) |
| INT001 Critical Journey | PR #224 @ `7c862e1` merged; final review PASS 6032179432 | PASS (full frozen matrix: 106 PASS + 4 + 1-partial + 1 NOT_EXERCISABLE-by-authority, zero FAIL/NOT_RUN; K1/K2/K3 closed) |
| VAL001 visible matrix | run-1 7/8 + routed VAL001-1 → successor FULL 8/8 PASS on `89f9331` (6036404395) | PASS (one candidate; cold pull; repeated N001 gate; crash/currentness; auth; fidelity; claimed provider scope; v0.3 regression) |
| Candidate Freeze | #132 comment 6036436675 | FROZEN (v0.4-rc1) |
| Hidden Validation | `zcode-kimi-hidden-val-01`, private pack, blind to builders; public table 6040195212 | PASS (8/8; zero escapes; private detail outside GitHub per the prohibition) |
| Repository integration | this record + evidence-branch merge + `version/v0.4.0` → `main` + tag `v0.4.0` → `89f9331` | PASS (below) |

## 2. Evidence inventory

- `verify/v0.4-*` per-task evidence directories (merged with their concerns).
- VAL001 public-safe evidence: branch `verify/v0.4-val001` @ `25df8884d8fe1bb0e3ca03d43d9a486d27eac1ce` (0 files outside `verify/v0.4-val001/**`), merged into the release record by this closure.
- INT001 final run `verify/v0.4-int001/run-20261007-b1r4/` (+ the post-review wording dispositions @ `8a0ef1cf`).
- Hidden validation: public-safe verdict table on #132 (6040195212); pack/report/harness retained PRIVATE outside the repository per the frozen prohibition on publishing hidden material.

## 3. Non-claims and known limitations (binding)

1. **Storage durability:** Fs is development durability only (process-death evidence); **no power-loss claim; OSS_PRODUCTION_DURABILITY=NOT_CLAIMED** (the OSS tuple was never run in v0.4).
2. **Single-instance control plane:** the CP is validated as a single instance — the in-process nonce store and the process-local command-delivery registry (VAL001 O1–O3: an op orphaned by CP death stays ADMITTED until reconciliation; a P0-fenced env blocks that env; no successor re-attach across CP death) are known single-instance characteristics. Multi-instance nonce and cross-CP-delivery are NOT_CLAIMED.
3. **Replacement boundary:** the two-worker replacement tuple is structural (same host, storage-mediated); cross-machine replacement is NOT_CLAIMED.
4. **ALLOC001 bare-intent re-placement (#8):** an intent that fails placement does not self-re-place; reconciliation (restart) re-places it when capacity returns, and still-stranded intents are durably recorded. Reconciliation-owned by design in v0.4.
5. **N5 wrong-env tamper** is NOT_EXERCISABLE by tamper authority (INT001 record).
6. **N9 purge surface:** the DTO `purge_pending` maps to the durable row + terminal DELETE response (ENV002-K4/LIFE-7-pos) — restated per the INT001 final review.
7. **Legacy W1 workaround** in `packages/cli/src/workarounds.ts` is now a passthrough; its docblock is stale (cosmetic; removal deferred to v0.5).

## 4. Documentation reconciliation (this commit)

- Known-limitations record (this file) — the consolidated authority for §3.
- Stale-wording fixes accumulated from review P3s: the WIR001 L3 G5-residual note, the gateway port-contract sentence (`application-gateway.ts:512` doc comment — code untouched), and the INT001 evidence annotations already fixed at `8a0ef1cf`.
- The dispatch-citation correction: the RT003 bound pack referenced by #220's dispatch is `docs/implementation/v0.4/execution-packs/RT003/23b62f2d/` → the actual bound pack directory is `2189c484` (fidelity was verified against the real pack by the #221 review).

## 5. Release identity

- Immutable baseline: tag **`v0.4.0`** → `89f9331149e04836a584bbb1d52fcdbe30e05699` (the frozen, validated candidate; documentation-only commits after the freeze do not invalidate the candidate per the freeze record, and the tag anchors the validated identity).
- `version/v0.4.0` (including this closure commit and the evidence merge) is reconciled into `main`.
- v0.5 predecessor notification: exact baseline published to #185.

RELEASE_QUALIFICATION=READY
