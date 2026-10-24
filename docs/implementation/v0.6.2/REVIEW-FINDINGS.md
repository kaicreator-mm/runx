# runx v0.6.2 — Persistent Review Findings Register

Status: CONTROLLER-HELD authoritative findings list for v0.6.2 planning. This file **only records findings and their Task mapping**. It adds no scope, fixes nothing, and must not be read as claiming any repair or any executed validation — every mapped fix starts NOT_RUN until its Task Pack is executed and reviewed.
Baseline of both reviews: `main@9b4328d76751d56bf54dc964034b34f816bd61a8`.
Product authority: [SCOPE](SCOPE.md) §2 (this register itemizes that scope as concrete findings; it never widens it).

## 1. Source reports

| # | Report | Character | Baseline |
| --- | --- | --- | --- |
| R1 | v0.6.1 代码 / 安全 / 可靠性 review（code, security, reliability review） | behavioral defects with fail-closed corrections | `main@9b4328d` |
| R2 | v0.6.1 结构 / 抽象 / 设计质量 review（structure, abstraction, design-quality review） | structural/refactor findings, behavior-preserving | `main@9b4328d` |

Recorded repro results from the reviews (evidence of exploitability/wrongness on the baseline, not proofs of any fix):

- **Admin 非法角色提权** — an API token carrying an unknown/invalid role is accepted at the trust boundaries and receives elevated access instead of being refused.
- **Acquiring 重铸 lease** — a CP restart / transient unknown outcome on an `Acquiring` lease re-mints the provider effect (second instance/token) instead of resuming the same durable lease.
- **App query 拒绝** — application-layer list/filter/pagination requests are rejected/mishandled at the assertion boundary (query is outside the authenticated assertion), demonstrating the missing authenticated query channel.

Severity scale: `critical | high | medium | low`. Mapping refers to the Task Packs in [TASK-PACKS](TASK-PACKS.md); architectural constraints cited are [ARCHITECTURE](ARCHITECTURE.md) AD-1…AD-8.

## 2. Register

### A. Admin and tenant security (SCOPE §2.A)

| ID | Finding | Severity | Task |
| --- | --- | --- | --- |
| F-A01 | API-token roles not runtime-validated at every trust boundary; unknown/invalid roles accepted at mint/readback/authorization (repro: privilege escalation) | critical | T01 |
| F-A02 | Login `next` redirect accepts protocol-relative/external targets (open redirect) | high | T01 |
| F-A03 | `/api/v1/summary` cannot distinguish CP failure from an empty job set; UI clears failure indicators on unknown data | medium | T01 |
| F-A04 | Login abuse protection absent; unbounded synchronous password-hash work (scrypt) in the event loop | high | T01 |
| F-A05 | Agent-facing runtime-revision reads bypass lease/tenant/visibility/READY authority (direct Store reads via the environment agent registry) | high | T02 |

### B. Application protocol (SCOPE §2.B)

| ID | Finding | Severity | Task |
| --- | --- | --- | --- |
| F-B01 | No shared canonical invoke-envelope schema; Admin signer and CP verifier duplicate divergent logic | high | T02 |
| F-B02 | Query unauthenticated: unsigned side channel outside the method/path/body/tenant/role/operation assertion (repro: valid queries rejected / tampered queries accepted) | high | T02 |
| F-B03 | Assertion validity window/nonce retention unbounded — caller-selected far-future expiry extends retention | high | T02 |
| F-B04 | Malformed/oversized/ambiguous queries not deterministically fail-closed; no bounded canonical query representation | medium | T02 |

### C. Acquire, lease and provider recovery (SCOPE §2.C)

| ID | Finding | Severity | Task |
| --- | --- | --- | --- |
| F-C01 | Generic acquire recovery: restart/unknown outcome re-mints effect instead of resuming the same durable effect/lease/token (repro: Acquiring lease re-mint) | critical | T03 |
| F-C02 | Abandoned `Requested`/`Acquiring` lease states lack recovery/GC semantics; sweeper/reaper coverage gaps | high | T03 |
| F-C03 | Tencent duplicate-token recovery can bind a missing resource ID; no ownership/currentness reconciliation + deadman before success | high | T03 |
| F-C04 | Provider response-loss classified as definitive failure; resource-ID-less success representable at the adapter boundary | high | T03 |
| F-C05 | Aliyun GC silently collapses to a default region instead of the provider's configured regions | medium | T03 |
| F-C06 | Spotpick caches total-provider-outage empty result as healthy capacity; degraded/warning state not surfaced; cache growth unbounded | high | T03 |
| F-C07 | Lease terminal-state/cancellation invariants break under observe/release/cancel races; environment leases can lose real tenant | medium | T03 |
| F-C08 | Woodpecker elastic burst continues to the next candidate after an indeterminate acquire, minting another lease/provider effect instead of stopping or resuming the same-key lease (independent PR #617 M1) | high | T05 |

### D. Worker execution, network and artifacts (SCOPE §2.D)

| ID | Finding | Severity | Task |
| --- | --- | --- | --- |
| F-D01 | Job and Environment lanes run two parallel lifecycle copies without one lifecycle authority | high | T08 |
| F-D02 | Gated Environment execution lacks Job-equivalent budget/counter/heartbeat monitoring; monitor failures not fail-closed | high | T08 |
| F-D03 | Independent gate watchdog not actually composed/supervised in production; no process independence — agent death silences it; no verified cut on stale heartbeat | high | T08 |
| F-D04 | Process timeout/abort does not handle descendant processes; environment stop/release/deadman does not drain/abort in-flight work; restart cleanup not scoped to owned leftovers | medium | T08 |
| F-D05 | Artifact collection/storage writes lack object/count/total-byte limits and streaming (OOM/silent truncation instead of typed error) | medium | T08 |
| F-D06 | Docker/containerd cleanup not scoped to current execution identity — can delete another job's containers | critical | T08 |

### E. Woodpecker and relay (SCOPE §2.E)

| ID | Finding | Severity | Task |
| --- | --- | --- | --- |
| F-E01 | Whole-request deadlines miss response body — stalled body can permanently stop the scaler loop | high | T05 |
| F-E02 | Retry policy does not separate idempotent reads from non-idempotent mutations; `createAgent` blind POST retries accumulate duplicate agents | high | T05 |
| F-E03 | Bootstrap env keys allow override of reserved values through newline/shell/EnvironmentFile injection | high | T05 |
| F-E04 | Relay shared-store outage/fallback policy implicit: fallback not restricted to the configured authority origin, integrity not always re-verified before serving, outage cached/surfaced as healthy | high | T05 |

### F. Existing Service and SSH findings (SCOPE §2.F)

| ID | Finding | Severity | Task |
| --- | --- | --- | --- |
| F-F01 | Service RUNNING intent-binding defective (#536) | high | T04 |
| F-F02 | Service STOP retry unbounded/untruthful (#537) | high | T04 |
| F-F03 | RUNNING proof retry unbounded, including the node-agent gated-runtime evidence side (#538) | high | T04 |
| F-F04 | CP-side SSH revoke fence callback + duplicate-read reduction missing/partial (#535/#539) | high | T07 |
| F-F05 | SSH trusted composition incomplete: auth socket, peer verification, startup reconciliation, bounded periodic sweep, independent watchdog not wired in the production path | high | T07 |
| F-F06 | Cross-package `../../contracts/src/...` deep imports bypass the public `@ecf/contracts` entrypoint; no recurrence guard | low | T12 |

### G. Admin, storage and read-side bounds (SCOPE §2.G)

| ID | Finding | Severity | Task |
| --- | --- | --- | --- |
| F-G01 | Cache eviction without explicit tenant scope — evicting one tenant erases all tenants | high | T06 |
| F-G02 | Admin log/read endpoints re-transfer/render whole history per request instead of bounded incremental reads/pagination | medium | T06 |
| F-G03 | Signed URL TTL and storage read/write modes lack bounded contracts | medium | T06 |

### H. Structural quality and architecture (SCOPE §2.H; R2)

| ID | Finding | Severity | Task |
| --- | --- | --- | --- |
| F-H01 | `SqliteStore` monolith: aggregate repositories, one handle and one Unit of Work not separated (AD-3) | medium | T10 |
| F-H02 | `createAdminServer` monolith: composition/auth/routes/views not separated behind the facade (AD-4) | medium | T09 |
| F-H03 | `EnvironmentAgentRegistry` responsibilities incoherent; runtime import cycles through service/store surfaces (AD-6) | medium | T11 |
| F-H04 | `ReuseObjectStore` / `GateRuntime` lifecycle ownership extraction opportunities without contract change (AD-6) | low | T11 |

### I. Tests, CI, documentation (SCOPE §2.I)

| ID | Finding | Severity | Task |
| --- | --- | --- | --- |
| F-I01 | CI fires only on `planning/v0.6-task-dag`; no main/version-branch deterministic regression profile with real exit codes | medium | T12 |
| F-I02 | Default test commands miss quality scripts and restricted launcher tests; `.test.mjs` blind spots | medium | T12 |
| F-I03 | Linux-only tests unguarded on Windows (spurious failures) while required Linux coverage risks silent loss; profiles not platform-matched | medium | T12 |
| F-I04 | README/support matrix does not separate v0.6.2 source completion vs qualification vs full-capability release | low | T12 |

## 3. Usage rules

- **T12's defect→regression table takes this register as its mandatory input**: every F-ID maps to a named regression test or an explicitly documented environment blocker at closure.
- Task acceptance sections reference these findings; a Task closes a finding only via executed, reviewed evidence on its own exact SHA — this file never records a fixed state.
- New findings discovered during execution are appended here by the controller with a new F-ID and mapping; they never silently extend a Task Pack's allowed scope.
- This register is scope-itemizing only: if any entry were found to exceed [SCOPE](SCOPE.md) §2, SCOPE wins and the entry is corrected here, not implemented.
