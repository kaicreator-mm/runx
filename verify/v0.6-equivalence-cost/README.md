# verify/v0.6-equivalence-cost — Q05 (#361) four-cell equivalence + total cost

## Binding

| field | value |
|---|---|
| Task | #361 Q05 four-cell equivalence + total cost |
| Claim | `Q05VAL-20261013T023000Z-FA4C2FA` (posted before any test: [#issuecomment-6138432342](https://github.com/kaicreator-mm/runx/issues/361#issuecomment-6138432342)) |
| Source baseline | `planning/v0.6-task-dag` @ `fa4c2fa6405ffacdd76560bbcc6e6cd309f46cee`, tree `73c119be84da85a50033471fc24cf43f4cc34c0e` (WSL clone verified HEAD/tree equal) |
| Source writes | none — read-only validation; evidence only in `verify/v0.6-equivalence-cost/` |
| Host | WSL2 Ubuntu 26.04.1 **root**, kernel `6.18.54.1-microsoft-standard-WSL2`, native dockerd 29.1.3, nftables 1.1.6, kernel NFSv4.1 client (`nfs-common`/`mount.nfs4`), Node v24.21.0 |
| Server plane | NFS-Ganesha **V4.3** container (ubuntu:24.04 + `nfs-ganesha`+`nfs-ganesha-vfs`+`rpcbind`) on `q05net` 172.31.202.0/24, sec=sys, root_squash, Lease/Grace 15s — same server release and lease model as Q02's qualified fence evidence |
| Date | 2026-10-13T05:59–06:01Z (final clean run; iterations disclosed below) |

Predecessor admission at this SHA: Q01 #404 QUALIFIED, Q02 #405 QUALIFIED (trusted
single-active-writer scope), Q03 #406 QUALIFIED, Q04 #408 QUALIFIED (image chain —
explicitly does NOT admit Native execution), Q06 #407 guard core proven.

## Declared four-cell matrix (D-08 / CJ5 / Issue #361)

| cell | status | basis |
|---|---|---|
| A Docker+Local | **EXECUTED** | R01 Docker lane + Q01/Q03 qualified preconditions |
| B Docker+NFS | **EXECUTED** | Q02's qualified single-active-writer fence scope, same engine/kernel/lease model |
| C Native+Local | **NOT_RUN_UNSUPPORTED** | live negative oracle N1/N2 + preconditions below |
| D Native+NFS | **NOT_RUN_UNSUPPORTED** | all C preconditions; NFS cell qualified only in the Docker-backed scope |

This is a **partial matrix** (2 of 4 executed). Equivalence is claimed **only
between A and B**; no Native parity is inferred and no full-matrix PASS is claimed.

## Pinned app/input (identical bytes for both executed cells)

- Image: `busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e` (recorded tuple digest, daemon-verified via RepoDigests)
- App fingerprint: `53fc0eb33e1c076d75120441dc6fff555f4c411a5dc495dd2cb7039276d10180` (sha256 over the three pinned scripts)
- Three payloads: success (deterministic dataset+checksums+gated proxy fetch), failure (`exit 1` after partial write), 12×1s chunked stream (outage probe)

## Chain executed (all product code REAL and read-only)

Per executed cell: `OciGatedRuntime.prepare` (real holder + real N001 netns gate,
fresh inode readback) → **`admitV06DockerExecution`** (real CP admission on
daemon-observed digest/gate/lease facts → `ADMITTED`) → **`executeV06GatedOci`**
(real agent dispatch gate → `DISPATCHED`) → gated lane `launch` → verified
`teardown`. Cell B's `/workspace` is a **real kernel nfs4.1 host mount** created
through the REAL S01 chain (`admitV06WorkspaceMount` CP-side →
`applyV06WorkspaceMount` agent-side, the port performing the actual
`mount -t nfs4 -o vers=4.1,sec=sys`).

## Oracles — `ALL_ORACLES_PASS` (19 oracle groups, 39 PASS events, exit 0)

| # | oracle (Issue #361 / D-08 / CJ5) | observed |
|---|---|---|
| A1 | cell A admission via real CP code | `ADMITTED`, digest daemon-verified |
| A2 | cell A dispatch via real agent gate + gated lane | `DISPATCHED`, exit 0, `CELL_DONE` |
| A3 | cell A failure-input semantics | exit 1, `out/partial.txt` only |
| B1 | cell B storage plane via REAL S01 chain | `READY`/`MOUNTED`, kernel nfs4 mount line recorded |
| B2 | B vs A **functional parity** | exit 0≡0; stdout sha `3153350…` equal; stderr sha (empty) equal; 5 workspace files, per-file sha256 identical |
| B3 | B vs A failure-run parity | exit 1≡1, file list `[out/partial.txt]` equal |
| B4 | unproven-fence successor re-admission | `BLOCKED_STALE_OWNER`, host nfs4 mount count unchanged (zero physical effect) |
| B5 | mid-run storage outage (server crash-restart, export revoked — Q02's fence shape) | typed failure: `timedOut=true` exit 137 (hard-mount writes blocked through grace; **never a false READY**); committed file survives byte-for-byte server-side (`stream-committed-v1`); completion marker ABSENT; 8 partial chunks on server, not promoted |
| N1 | live native admission negative | `desired_backend=native` → `UNSUPPORTED` ("backend not qualified for admission"), lane containers 0→0 |
| N2 | live native dispatch negative | schema-valid forged native plan (Q04-shaped QUALIFIED proofs) → agent gate `UNSUPPORTED` (dispatches docker only) |
| N3 | C/D recorded | `NOT_RUN_UNSUPPORTED` with exact preconditions (below) |
| EQ | functional vs security/storage separation | parity computed ONLY over exit/stdout/stderr/files; storage/fence/latency recorded separately |
| C1 | per-cell cost | see below |
| E1 | exact-name cleanup | zero q05 containers/networks/volumes/mounts/lo-alias |

### Storage/network/fence behavior — compared SEPARATELY from outputs (D-08)

- ownership: local files uid 0; NFS files uid 4294967294 (anon, `root_squash`) — expected storage delta, not a parity defect
- fence: B4 blocked with zero physical mounts; B5 outage typed failure with committed-survives/uncommitted-absent
- latency (host-side 8MiB write+sync+md5): local **39 ms** vs NFS **63 ms** (~1.6×)
- job wall: A prepare 634 / launch 380 / teardown 345 ms; B 558 / 399 / 338 ms — NFS delta within noise at this workload size (launch +5%)
- network gate identical in both cells (same holder netns gate class; 2 proxy hits each; gate counters live)

## Native cells — exact failing preconditions (N3)

1. Live product admission returns `UNSUPPORTED` for `desired_backend=native` at this tree — `packages/control-plane/src/v06-execution-admission.ts` ("Native stays disabled until a real Q04-qualified host binding is integrated").
2. Live agent dispatch gate returns `UNSUPPORTED` for any non-docker plan — `packages/node-agent/src/v06-execution-gate.ts` ("Native/containerd remain disabled until separate qualification").
3. Q04 #408 qualified the provider **image chain only** and explicitly does not admit Native execution.
4. R01's Native stage is gated on B01 integration + positive Q04 evidence (DAG-FREEZE RUNX337-P2-01) — not integrated at this tree; D-08b keeps Native P0 unadmitted without exclusive-VM/ABI/isolation proofs.

## Total cost (CJ6/J6 dimension; DAG journey table "CJ6 total measured cost")

| component | measured / referenced |
|---|---|
| pinned image | 2,222,118 bytes; workload+holder container RW layers 8.19 kB + 4.1 kB (virtual 4.59 MB each) |
| Worker disk | workspace 8,388,783 bytes per cell (incl. 8 MiB opbench); engine volumes 421.5→429.9 MB across the run (q05data ≈8.4 MB) |
| shared storage | NFS export `/exports/wsa` 8,388,783 bytes; NFSv4.1 per-op traffic (mountstats): READ 66 ops/8.39 MB, WRITE 14 ops/8.39 MB, COMMIT 1, OPEN 7, CLOSE 16 — sec=sys, lease_time=15 |
| traffic | internal-only for these cells (gated proxy fixture ×2 per cell; gate counters recorded); zero external egress |
| compute/launch latency | per-phase wall above; admission <2 ms |
| image/snapshot + cloud Worker minimum | **referenced from Q04 #408 (not re-run)**: 40 GB image / ~39.9 GB root fs floor for `ecs.e-c1m2.large`; full prepare→CreateImage→fresh-boot cycle < ¥0.1 |
| ingress | not applicable for job cells (no Exposure exercised) — Q06 #407 |

## Named local suites on the exact tree (WSL Linux)

`pnpm exec vitest run` over `v06-execution-admission` / `v06-workspace-binding` (control-plane) + `v06-execution-gate` / `v06-workspace-mount` (node-agent): **4 files, 19 tests, 19 passed**.

## Measured qualified default/subset decision (Q05 contract)

- **Docker+Local stays the qualified default** (baseline; separately usable).
- **Docker+NFS is a qualified opt-in subset** in Q02's trusted single-active-writer fence scope: functional parity proven on this pinned app/input; storage behavior (ownership/latency/fence/outage) verified as a SEPARATE axis with typed failures and no false READY.
- **Native remains disabled** — no default promotion from a partial matrix; cells C/D are `NOT_RUN_UNSUPPORTED` with live fail-closed product evidence.
- CJ5 Native coverage is **uncovered** by any qualified mechanism at this tree → per the DAG, Q07 must keep Native journeys HOLDed and route to Product authority (a disabled feature is not a PASS).

## Truthful disclosures

- **Harness iterations before the final green run** (all in the worktree history of this evidence dir): (1) proxy-URL seq mismatch vs gate intent — workload wget denied (the gate working as designed); (2) ubuntu base image's default CMD exits instantly — ganesha container was dead and the first readiness check false-positived on a daemon error string; both fixed (`sleep infinity` + strict numeric assertion); (3) missing `rpcbind` in the init chain; (4) ubuntu splits the VFS FSAL into `nfs-ganesha-vfs` — server booted with zero exports until the package was added; (5) the three workloads initially shared one export root and would have contaminated parity — redesigned to per-run exports `/wsa /wsb /wsc`; (6) B4 fixture first produced `FOREIGN_OWNER` (my fixture semantics), corrected to the successor-current-owner + unfenced-prior-writer shape that yields `BLOCKED_STALE_OWNER`; (7) after the B5 crash-restart, a post-outage client `dd` on the healthy `/wsa` hard mount blocked in D state (uninterruptible RPC) — all healthy-server captures moved BEFORE the outage, after which no client I/O touches NFS; (8) the first mountstats extraction grabbed the wrong block (entries are not blank-line separated) — fixed to line-based slicing and re-run.
- One WSL distro restart occurred mid-iteration (round 7 died between B5 and roll-up; `/tmp` wiped). The committed artifacts are from the final complete run only.
- Host provisioning acts for this E3 (disclosed, host reverted): `apt install nfs-common`, `modprobe nfs`, dedicated lo alias `10.220.53.1/32` for the DNS fixture (removed in cleanup). The ganesha image was built locally from ubuntu:24.04 via the aliyun apk/apt mirror because `dl-cdn.alpinelinux.org` and ubuntu archives are not uniformly reachable from this engine's containers.
- Kernel on the final run is `6.18.54.1` (WSL updated its kernel mid-session from `6.18.40.1` that Q02/Q03 recorded); docker 29.1.3 / nft 1.1.6 / Node v24.21.0 / Ganesha V4.3 unchanged — same authorized host, disclosed tuple drift.
- B5's typed failure is a lane-timeout kill (exit 137) rather than a self-exit: with `hard` mounts the client's blocked writes never error out before the job deadline. The oracle accepts either typed-failure shape and records which occurred; committed/uncommitted separation was verified server-side, not through the wedged client.
- No cloud provider was billed by this task; the cloud-side cost rows are referenced facts from Q04's evidence, not re-runs.
- DAG journey-table numbering drift: the DAG's "CJ6 total measured cost" corresponds to PRD-r1's "CJ7 Total-cost evidence" (PRD CJ6 is Service exposure, owned by Q06). Semantics, not numbering, drove this validation.
- **Pre-existing local-gate failure, not caused by this diff**: the full local suite at this exact tree runs 2196 passed / 1 failed — `control-plane test/store-single-active.test.ts T08` (READONLY leg). Proven pre-existing and posture-dependent: it fails identically at the pre-evidence baseline `676fbc1`; it fails as Linux **root** (the authorized E3 posture — root bypasses the leg's `chmod 444` read-only probe, so the expected `SQLITE_READONLY(8)` never surfaces and `errcode` reads NaN) and on Windows; it **passes as non-root uid 1000 on Linux at the same tree** (`Test Files 1 passed`, the CI posture). This diff changes zero non-`verify/` files; the defect routes back to the owning store concern (K01/D003), not to a read-only validator.
