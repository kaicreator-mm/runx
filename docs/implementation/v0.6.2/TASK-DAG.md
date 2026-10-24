# runx v0.6.2 — Task DAG

Status: FROZEN PLANNING — dependency edges here become canonical only when the controller materializes them as **native GitHub Issue dependencies** (blocked-by edges); after materialization the live native readback is the authoritative DAG, and this file is the frozen planning checkpoint it was derived from.
Baseline: `main@9b4328d76751d56bf54dc964034b34f816bd61a8`. Integration: `version/v0.6.2`. Packs: [TASK-PACKS.md](TASK-PACKS.md).

## 1. Nodes

| Task | Concern (one line) | Merge target | Review | Validation scope |
| --- | --- | --- | --- | --- |
| T01 | admin-security | `version/v0.6.2` | required | concern |
| T02 | app-protocol-tenancy | `version/v0.6.2` | required | concern |
| T03 | acquire-recovery | `version/v0.6.2` | required | concern |
| T04 | service-lifecycle | `version/v0.6.2` | required | concern |
| T05 | woodpecker-relay | `version/v0.6.2` | required | concern |
| T06 | storage-read-bounds | `version/v0.6.2` | required | concern |
| T07 | ssh-s3-composition | `version/v0.6.2` | required | concern |
| T08 | worker-execution | `version/v0.6.2` | required | concern |
| T09 | admin-structure | `version/v0.6.2` | required | concern |
| T10 | store-structure | `version/v0.6.2` | required | concern |
| T11 | runtime-structure | `version/v0.6.2` | required | concern |
| T12 | quality-ci-docs | `version/v0.6.2` | required | concern (integration/closure remains controller-owned) |

## 2. Edges (real completed-result dependencies only)

```text
T01 ─┬─→ T06 ─┐
     └─────── T09
T02 ─┬─→ T10
T03 ─┤
T04 ─┤
T06 ─┤
T07 ─┘
T04 ───→ T08
T08 ─┬─→ T11
T10 ─┘
T01,T02,T03,T04,T05,T06,T07,T08,T09,T10,T11 ───→ T12
```

Total: **22 native dependency edges** (T08←T04; T06←T01; T09←T01, T06; T10←T02, T03, T04, T06, T07; T11←T08, T10; T12←each of T01–T11). Acyclic: T01 is a root; every edge points from an earlier wave to a later wave.

| Edge | Why it is real (code-baseline dependency, not conceptual ordering) |
| --- | --- |
| T06 ← T01 | T01 and T06 both correct `packages/admin/src/pages.ts` and `packages/admin/src/routes/read-operations.ts` (plus `server.ts` wiring); T06's bounded reads ride on T01's already-merged failure-vs-empty and route corrections in the same files. Parallel ownership of these files would silently overwrite T01's semantics — real dependency, not convenience ordering. |
| T09 ← T01, T06 | T09's mechanical split rides on T01/T06's already-merged corrections inside the same `server.ts`/routes files; splitting before those merge would force re-base or semantic conflicts inside one file. |
| T10 ← T02, T03, T04, T06, T07 | The store split must preserve, not shuffle, the behavior fixes that land in store-touching code paths (envelope authority, lease recovery states, service lifecycle persistence, SSH fence callbacks, and T06's bounded `listLogs` SQL/API contract); repository extraction after those merge avoids rebasing structural work under moving behavior. |
| T06 → T10 (same edge) | T06 adds a bounded `listLogs` SQL/API contract inside the same Store surface T10 splits. Without this edge the two tasks could rewrite the same contract concurrently. |
| T08 ← T04 | The shared ExecutionSupervisor absorbs service-lifecycle terminal semantics that T04 defines (including #538's node-agent `oci-gated-runtime` proof-retry correction); T08's environment lane must monitor against T04's merged RUNNING/STOP contract, and the shared `oci-gated-runtime.ts` surface is serialized by this edge. |
| T11 ← T08, T10 | Registry/GateRuntime/ReuseObjectStore extraction must not freeze pre-supervisor or pre-UoW shapes; neutral ports depend on the supervisor and store facades as merged. The edge also transitively serializes T11's registry edits after T02 (T02 → T10 → T11). |
| T12 ← T01…T11 | Central wiring (CI profiles, import-guard deep-import replacement overlapping the `v06-*` files owned earlier by T03/T04/T07/T08, docs truth) happens only after all source concerns are merged. |

Non-edges (deliberate): T01/T02/T03/T04/T05/T07 share no required unmerged baseline among themselves; per the decomposition standard they are independent concerns, not a stack. T06's only prerequisite is T01.

## 3. Parallelism

- **Wave 1:** T01, T02, T03, T04, T05, T07 may each start from the **same baseline** (`main@9b4328d` → first integration HEAD) and proceed as independent branches/PRs (independent branches, not stacked PRs — none is only correct with an unmerged sibling present). The **maximum concurrent in-flight tasks is controller-controlled** at dispatch time (host capacity, review bandwidth, and shared-runner load); this document deliberately does not fix a number.
- **Wave 2:** T06 (after T01), T08 (after T04), T09 (after T01+T06), T10 (after T02+T03+T04+T06+T07). These four may run concurrently with each other once their own prerequisites are merged; each starts from an integration HEAD containing its prerequisites.
- **Wave 3:** T11 (after T08+T10).
- **Wave 4:** T12 (after all).
- **Write-conflict controls (controller enforces at merge review):**
  - `packages/admin/src/server.ts`/`pages.ts`/`routes/read-operations.ts`: serialized by **T06 ← T01 ← T09** (T06 restricted to function-signature wiring; T09 owns the structural split). The controller confirms at each merge that the predecessor's corrections survive (T06 rebases on T01's HEAD; T09's route-inventory identity test must show T01's failure-vs-empty and T06's bounded-read behavior intact).
  - `packages/control-plane/src/environment-agent-registry.ts` is touched by T02 (revision-read authority) and T11 (responsibility split). This is serialized **transitively by the DAG** (T02 → T10 → T11), so no extra edge is needed; T11 starts from a HEAD containing T02's registry changes.
  - `packages/node-agent/src/oci-gated-runtime.ts` is touched by T04 (#538 proof-retry correction) and T08 (supervisor integration). Serialized by the **T08 ← T04** edge; T08 starts from the merged T04 HEAD.
  - `packages/control-plane/src/api.ts` and `store/{sqlite,store-contract}.ts` log-read surfaces are touched by T06 (bounded `listLogs`) and T10 (repository extraction). Serialized by the **T10 ← T06** edge; T10 preserves the bounded contract instead of forking it.
  - T04 and T07 both touch `packages/control-plane/src/v06-*` files but mostly disjoint sets (`v06-service-*` vs `v06-ssh-*`); controller watches the merge order and any fence-callback adjacency.

## 4. Critical path

```text
baseline → T01 → T06 → T09 → T12          (4 edges)
baseline → T02/T03/T07 → T10 → T11 → T12  (4 edges)
baseline → T04 → T08 → T11 → T12          (3 edges)
```

Two chains tie at 4 edges: the admin chain (T01→T06→T09→T12) and the store chain (T02/T03/T07→T10→T11→T12). T10's four-prerequisite fan-in still makes T02/T03/T07 merge latency a pacing factor; controller should prioritize reviewing Wave 1 accordingly.

## 5. Drift, re-basing and integrity rules

- **BASE drift:** if a PR's target (`version/v0.6.2`) advances past its base while open, concern-targeted evidence MAY be reused only through an explicit validation-impact decision proving the delta does not affect the concern (VALIDATION.md §5); otherwise re-run affected gates on the rebased HEAD.
- **No readiness fabrication:** a task is dispatchable only when its dependency edges are completed merges (native readback), never by relabeling.
- **One writer per concern:** if two PRs end up editing the same file beyond their declared overlap notes, the controller stops the second writer; parallel CI-green is not mergeability evidence.
- **Material DAG mutation** (split/merge/supersede of these tasks after materialization) follows the DAG governance standard via controller action only.
- **Integration and closure:** cross-component integration journeys, full regression on the final integrated SHA, real-environment tuples and any release qualification are **controller-owned activities outside T01–T12**; T12 only owns its declared central-wiring concern.

## 6. Completion definition (per SCOPE §4, restated for the DAG)

All 12 packs integrated into `version/v0.6.2` with required review; every reported defect carrying a named regression test or an explicitly documented environment blocker; typecheck and all applicable deterministic profiles passing on the final integrated SHA; remaining real-environment qualifications recorded as NOT_RUN/BLOCKED in current documentation. Version RELEASE stays BLOCKED pending the owning release authority.
