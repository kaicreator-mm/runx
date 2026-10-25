# runx v0.6.2 — final adversarial review

Date: 2026-10-25

## Verdict

**MERGE_READY** from two independent adversarial review contexts: correctness/security and architecture/code-quality. Both reviewed the complete `main` merge-base through product commit `7399c3323609207c3b7119945ca373683325336c`, not only the final fix. Neither found a P0 or P1 defect.

The review conclusion is that the refactor achieved its stated goals and the code quality is suitable for integration:

- Oversized Admin, Store and environment-registry implementations were reduced to real facades/composition roots with meaningful responsibility boundaries, not renamed god objects.
- `StoreUnitOfWork` remains the sole DB handle and transaction authority; cross-aggregate atomicity, CAS, single-active admission and public error identity are preserved.
- `ExecutionSupervisor` is the single covered execution-lifecycle authority on both lanes; gated work retains independent OS watchdog enforcement and ungated development work does not acquire new watchdog requirements.
- Repository/UoW, Ports & Adapters, Strategy, state machine and policy objects are used at actual ownership boundaries without introducing an inheritance tree or catch-all abstraction layer.
- The two known module cycles are broken by neutral leaves. Runtime SCC cycle detection and the contracts import guard both have negative controls; UNKNOWN is not accepted as proof of acyclicity.
- Public API inventories, legacy no-query assertion bytes, error identity and route behavior remain covered by executable compatibility checks.

## Independent findings and dispositions

No merge-blocking finding remains. The following are explicitly non-blocking follow-ups, not silently ignored evidence:

| Follow-up | Disposition |
| --- | --- |
| Deterministic failed placement candidates can leave additional failed lease rows for later GC; no duplicate provider effect is possible on the proven no-effect path. | Optional additional regression documenting exactly one live binding after a later success. |
| Assertion nonce retention is process-local; a CP restart forgets the bounded ≤120 s replay window. Domain idempotency/CAS still converges replays to the same effect and assertion creation requires the channel secret. | Documented boundary; persist nonces only if restart-immune replay rejection becomes a requirement. |
| The authenticated password-change route still performs a bounded synchronous scrypt hash, although the login path was moved to bounded async work. | Non-blocking performance hardening: move password change to the same async bounded policy in a later task. |
| Some development compositions construct a supervisor without an independent watchdog; production `main()` injects it and ungated development behavior is unchanged. | Optional composition guard for future gated callers. |
| `environment-repository.ts` and `reuse-store.ts` remain large but aggregate-focused modules. | Optional future split by operation family; no second transaction authority or duplicated state may be introduced. |

A formatting-only observation in `leases.ts` and a low-risk note about the documented UoW `exec()` escape hatch have no behavioral impact.

## Evidence used in addition to source review

- The two reviewers independently ran targeted Admin, Store, gateway, scheduler, provider, watchdog, Woodpecker, contracts, storage, graph and lifecycle suites on the candidate; all reported green.
- Real Woodpecker AC9 passed 7/7 through the production gate, not an ungated fallback.
- Privileged SSH Accept=yes / UDS `SO_PEERCRED`, targeted revoke, bystander isolation, second-grant and parent-SIGKILL watchdog drain passed with two verified physical kills.
- Two-physical-host NFS O1–O7 and managed public-ingress H1–H9 plus replacement passed on the actual Singapore VM. Their scope limits are recorded in `REAL-ENVIRONMENT.md`.
- Final cloud census is zero for instances, keypairs, security groups, subnets, VPCs and managed resources.

## Final official gates

Candidate exercised by both official `task-check` runs: `2f7373f29a2bb0c5286f2201f3ccf794aba3cea4` (product code unchanged from the reviewed `7399c33`; the intermediate commit is documentation only).

| Gate | Result |
| --- | --- |
| Windows official `task-check` | **PASS**, real exit 0. Package suites: 3256 passed / 128 skipped; quality TS: 16 passed / 2 skipped; file-backed SQLite: 43/43. Restricted launcher is explicitly NOT_RUN on Windows. |
| Clean Linux nonroot official `task-check` | **PASS**, real exit 0, uid=1000, Node 24.21.0, clean clone and lockfile install. Package suites: 3308 passed / 76 skipped; quality TS: 17 passed / 1 skipped; restricted launcher passed; file-backed SQLite: 43/43. |

No pipeline was used to infer a failing command's status from a downstream `tail`, `grep` or `tee`; both final logs contain the actual gate exit marker.

## Integration boundary

Source review, deterministic Windows/Linux gates and the authorized real-environment checks are complete and support integration into `main`. This is not a tag, GitHub Release or production RELEASE qualification. Provider-specific limits and the frp-versus-Cloudflare / no-DNS-zone-CRUD boundaries remain explicit in `REAL-ENVIRONMENT.md`.
