# NET001 review checklist — W1-R2

> **BOUND — authoritative state (Controller reconciliation, 2026-10-02).** This pack is bound to `version/v0.4.0@2e2720caeb6832b0292382dbb2b94709490afd0c` (pack commit `d23ae3e9b15432daf589eb778290371ea2fc8668`; dependency completion RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4, ENV001@2e2720caeb6832b0292382dbb2b94709490afd0c) and is `PACK_CURRENT` for its builder dispatch. Any wording below that calls this pack a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded by this banner. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

Use for the required fresh independent exact-SHA concern review. This DRAFT becomes review authority only after Controller binding.

## Identity / scope

- [ ] Bound manifest has real 40-hex `base_sha`, real `base_tree`, RT001 and ENV001 completion identities, and validates against pinned schema.
- [ ] Candidate PR targets `version/v0.4.0`; reviewed HEAD/tree equal the dispatched exact identities.
- [ ] Diff is inside the bound allowed write set; no Product/L2/DAG/Task Pack/W0 contract/Store/API/scheduler/Environment lifecycle/root manifest changes.
- [ ] S3 serialization was current at implementation and review time.
- [ ] L3 exists and maps every NET001-K1..K8 and P1..P3/N1..N14/F1..F5 to code/tests.

## Runtime / network security

- [ ] Exact RT001 `repository@manifest_digest` is materialized and positively verified; tag/config-ID substitution cannot satisfy success.
- [ ] Pull credentials are absent from workload env/mounts/log/evidence; CP/agent tokens and runtime socket are absent too (K5/N3).
- [ ] Holder is trusted/inert, has an exact owned container ID, and its namespace inode is re-observed rather than assumed.
- [ ] Workload joins exactly the recorded holder namespace; no bridge/host/ungated/ProcessRuntime fallback exists (K2/N1/N14).
- [ ] Only owner-local workspace root is mounted at `/workspace`; no extra host mounts, host socket, NET_ADMIN or privileged mode.
- [ ] Existing N001 compiler and exact readback semantics are reused, not forked/weakened.
- [ ] Admission checks intended ruleset == fresh live readback, holder namespace inode equality and owner match after install and before process creation (K1).
- [ ] Existing DNS/proxy/class/metadata/direct-IP/byte-budget semantics are exercised on the holder target (N4..N8).
- [ ] Tamper/readback mismatch refuses/cuts fail-closed (N9).
- [ ] Independent watchdog heartbeat loss cuts the holder-target gate (N10); watchdog is not silently replaced by agent-only monitoring.
- [ ] Unsupported hard-cost policy and holder mismatch refuse before launch (N11/N12).

## A1 revision-backed Generic Job lane

- [ ] Branch is additive and selected only for a revision-backed Job with compatible gated-OCI capability.
- [ ] P3 proves actual executed manifest digest equals RT001 projection digest and K1 held before launch (K6).
- [ ] Missing capability/holder refuses before RUNNING with zero launched processes (K7/N13).
- [ ] No attempted fallback reaches ProcessRuntime/bridge/host/ungated container (N14).
- [ ] Existing JobRunner remains owner of assignment dedupe/fencing, retry/side-effect authority, status, logs, artifacts, budget/actions and timeout/abort.
- [ ] Legacy prebuilt Job gate identity/hash/policy is unchanged (K4/N2).
- [ ] F5 demonstrates legacy dedupe/retry/status/log/artifact/network regression suites unchanged (K8).

## Teardown / crash safety

- [ ] Normal, failed, timeout and abort paths use exact owned IDs and verified cleanup.
- [ ] Background grandchild is reaped (F1); revision-backed Job descendant + holder/gate teardown is complete (F4).
- [ ] Completion is not reported until workload descendants are absent, gate removal is verified, holder is removed and absence verified (K3/F2).
- [ ] Agent crash leaves resources discoverable by exact owned identity (F3); review does not reinterpret this as automatic replay/recovery.
- [ ] Broad Docker label scans are not used as ownership proof for NET001 teardown.

## Evidence / gates

- [ ] `pnpm install --frozen-lockfile`, package typechecks/tests, workspace typecheck and full test suite all ran on tested code commit C with exit 0 and non-regressed counts.
- [ ] Evidence commit E differs from C only under `verify/v0.4-net001/**`; `host.txt` names C/tree; raw `.txt` outputs and `SHA256SUMS` are committed.
- [ ] Real tuple is exact WSL Ubuntu + Docker 29.1.3 + nft 1.1.6 target (or a Controller-authorized replacement recorded before run); kernel/Node/pnpm/Docker/nft/iproute identities are in evidence.
- [ ] Privileged netns/nft execution is attributable to the authorized `wsl -u root` path; no secret material is committed.
- [ ] P2/P3, N4..N12 and F1..F4 have real-host evidence. Unit/fake evidence is not presented as real-host proof.
- [ ] Non-claims explicitly exclude unrun cloud/Aliyun, automatic crash recovery, Environment lifecycle, WIR001 routing and broader isolation/sandbox claims.

## Verdict routing

Any public-contract need -> `TASK_PACK_DEFECT`; weaker gate/fallback requirement -> `ARCHITECTURE_CONTRADICTION`; mis-bound/malformed pack -> `EXECUTION_PACK_INVALID`; material drift -> Controller rebind; required real tuple unavailable -> `BLOCKED`, never review PASS on fake-only evidence.
