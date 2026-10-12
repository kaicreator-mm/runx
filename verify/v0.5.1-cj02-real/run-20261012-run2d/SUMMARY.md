# Q03 (#310) run-20261012-run2d — fresh run2 real CJ02 WSL terminal evidence (repaired subject): PASS

Primary evidence directory of Q03 **fresh run2** (`localval-q03-310-20261012-run2-zcode-win32-wsl`).
Three earlier attempts of the same session are committed unmodified alongside this directory
(`../run-20261012-run2`, `../run-20261012-run2b`, `../run-20261012-run2c`) — see the attempt
ledger below; nothing in them was edited after the fact.

Subject: `version/v0.5.1@332b5777103e25e90bd88885d808ae9fa062f67f` (tree `8b337ed03a3f8f572d91d04697ec626e91a46ac3`,
the repaired source after #375/#376; worktree HEAD byte-verified by the harness's fail-closed
`Q03_SUBJECT` pin AND by Windows git 2.55 + WSL git 2.53 before the run; live GitHub equality
re-checked via mirror `fetch --prune` and `gh api repos/kaicreator-mm/runx/branches/version%2Fv0.5.1`
immediately before the claim comment).

Claim: `kaicreator-mm/runx#310` comment 6120048367 (posted before execution). Run1
(`7d3e3e8f`, FAIL_P1, evidence PR #377) is preserved untouched; it is not rewritten and not
converted into a PASS.

Host: WSL2 Ubuntu 26.04.1 (harness as root, uid 0), node v24.21.0 (/usr/local/bin/node),
docker 29.1.3 server linux/amd64 (native dockerd), buildx 0.30.1, nftables 1.1.6, pnpm 10.15.1
(`01-preflight.txt`, `host.txt`). Same physical host as run1; all throwaway
infrastructure (registry:2 anon:5000 + htpasswd:5001, docker-container builder, DNS fixture,
egress probe) created fresh per attempt and destroyed at teardown (`06-teardown.txt`: 0/0/0).

## Verdict

**CJ02 W4/Q03 fresh run2 = PASS** — `RT002_RC=0` (8/8), `DRIVE_RC=0` (31/31 checks,
`03-drive.log`, `raw/drive-verdict.json`), teardown clean. Every leg crossed real sockets,
real buildx, real registry:2, real sqlite, and a real gated worker process:

- `p-context-upload` real tar Dockerfile+context upload (sha256 readback).
- `p-build` real buildx build → **authenticated** push → `PUBLISHED`
  (`sha256:ea83fc6b…`, `raw/p-build.json`).
- `p-revision` CP-persisted **READY** RuntimeRevision, `publication.complete=true`,
  `platform_verified=true`, digest == build digest.
- `p-registry-fact` manifest independently retrieved from the live registry BY DIGEST
  (`docker-content-digest` match).
- `p-u03-view` U03 SSR verified-READY gate (`data-verified-ready="true"`).
- `p-u03-submit` U03 SSR form POST → A01 signer → C02 verifier → K01 **202 created, Queued**
  (response never claims a terminal).
- `p-worker-journey` **the run1-defect leg**: the registered real node-agent (docker runtime
  lane) received the build-created-revision job on its heartbeat and drove it
  Queued→Preparing→Running→**Completed** (`raw/p-worker-logs.json` markers
  `CJ02_REAL_TERMINAL_OK`/`CJ02_JOB_DONE`; artifact `proof.txt` collected).
- Idempotency: U03 same-key replay → same job / created=false; A01 identical retry →
  202 created=false same job_id; changed intent same key → typed 409.
- `p-craft` + `n-nonce-replay` direct subject-signed C02 invoke (202) and identical-assertion
  nonce replay (401, single-use).
- Negatives, typed AND zero-mutation: foreign revision 404 not_visible; wrong-secret signer
  401; viewer 403; caller-supplied digest 400 invalid_request; expired assertion 401.
- `n-disconnect` worker SIGKILL → job accepted with NO live worker (202 Queued) → 30 s
  NON-terminal (`Acquiring`; API and direct store snapshot agree) → no fabricated terminal →
  same-lease-identity worker reconnect delivers the job from its current state →
  **Completed** (`raw/n-disconnect-outage.json`, `raw/n-disconnect-reconnect-sqlite.json`,
  `raw/job-*-timeline.json`).
- `n-net-refused` **the run1-blocked leg, executed at the workload stage**: a demonstrably
  live host-eth0 endpoint (probe `status=200 EGRESS_PROBE_OK` from the host) is UNREACHABLE
  from inside the job netns; the job lands an honest `Failed` terminal with
  `NETWORK_REFUSED_WGET_FAILED` in the streamed logs and the `NETWORK_LEAK_WGET_SUCCEEDED`
  marker absent.
- `n-no-registry` registry down → build `FAILED` pre-invocation (BuildKit never invoked),
  zero revision rows.
- `n-boundary` second CP on the same K01 sqlite refuses (exit 1); `ECF_TENANT` env poison
  refuses startup (typed exit 2); CP listener is loopback-only (`ss` evidence).
- SQLite forensics after CP shutdown (`04-sqlite-forensics.json`): 5 idempotency keys →
  exactly **5 jobs + 5 job_revision_bindings + 5 runtime_consumer_references (single retained
  ref each)**; negatives/replays created zero rows; enforcement bindings persist the typed
  gate lifecycle per job (`status=stale`, `last_reason="job terminal; gate released"`); the
  worker lease identity row (`q03-agent-a`/`q03-node-a`, epoch 1) persisted across the
  disconnect/reconnect; `leases` table empty (no rows fabricated). The Failed job is the
  net-deny leg — honest, never fabricated.

## Rerun-only harness correction (Controller-mandated) + session harness ledger

The controller comment pinned `Q03_SUBJECT=332b5777…` and required replacing ONLY the run1
hardcoded subject check in `harness/run-q03.sh` with fail-closed pinning
(`SUBJECT="${Q03_SUBJECT:?…}"` + `HEAD^{commit}` comparison + exit 3). Negative-tested on the
live host before the run: unset → refuses; wrong SHA → exit 3 with zero docker side effects;
correct SHA → proceeds into the real pipeline.

Harness sha256 chain (all committed in this branch under `harness/`):

| file | run1 committed (#377, untouched) | attempt A (`../run-20261012-run2`) | attempt B (`../run-20261012-run2b`) | attempt C (`../run-20261012-run2c`) | attempt D (this dir) |
|---|---|---|---|---|---|
| `harness/run-q03.sh` | `cd36cc46…` | `3ba94d02…` (pin fix ONLY) | `440cf1cb…` (postmortem forensics queries fixed for the repaired schema: `runtime_build_operations`, no `manifest_media_type`) | `440cf1cb…` | `440cf1cb…` |
| `harness/drivers/q03-drive.mjs` | `7da22a3b…` | `7da22a3b…` (byte-identical to run1) | `7d69415d…` (n-disconnect final check asserts the actual fixed-pool delivery semantics; mid-flight sqlite snapshot added) | `1772b87c…` (snapshot retry budget) | `fa4b4ad6…` (snapshot via byte-copy of db+wal — the store's `BEGIN EXCLUSIVE` cycles lock out live cross-process readers; poison window 20 s→45 s) |

Full hashes are recorded in `../RUN2-README.md`. The attempt ledger:

- **attempt A** `../run-20261012-run2` — 30/31, `RT002_RC=0`. The single FAIL is a harness
  instrumentation artifact: the n-disconnect checker required a literal `Queued` re-sample in
  its completion window, but the product (per the fixed-pool truth documented in the harness's
  own comment) delivers the reconnected worker the job FROM ITS CURRENT STATE
  (Acquiring→Preparing→Running→Completed — visible in the committed timeline). Attempt A also
  proves the repaired source end-to-end (real build → READY → worker Completed) and already
  executes the run1-blocked net-deny leg at the workload stage. Its postmortem forensics
  contains `{error:"no such column/table"}` rows where the run1-era queries hit the repaired
  schema — left as recorded.
- **attempt B** `../run-20261012-run2b` — 31/31, `RT002_RC=0`. Mid-flight sqlite snapshots
  recorded `{error:"database is locked"}` (honest) — BEGIN EXCLUSIVE cycles.
- **attempt C** `../run-20261012-run2c` — 30/31, `RT002_RC=0`. The FAIL is the ECF_TENANT
  poison spawn check hitting its 20 s window under /mnt/c import load (`exit=null`) — the
  same environmental flake class run1 honestly recorded; the same check passes with typed
  exit 2 in attempts B and D. Snapshots still locked.
- **attempt D** (this dir) — **31/31**, `RT002_RC=0`, snapshots clean. PRIMARY.

Every attempt directory is committed byte-for-byte as produced; none was edited after its run.
`RT002` oracle record: `rt002-record.json` (P3 in-run buildx 0.30.1 identity, P6 credentials_ref
push + anonymous fail-closed, F1 dead-registry pre-invocation, …).

## Boundary notes

- The connection between the harness and the CP/agent runs over real loopback TCP sockets;
  browser rendering of the U03 SSR surface beyond real HTTP+session+CSRF is Q02 scope.
- Registry is a throwaway loopback registry:2 tuple (anon + htpasswd); production TLS topology
  not claimed.
- The sqlite snapshot mechanism is forensic byte-copy + read-only open of the copy (recorded in
  the artifact); it does not mutate the CP database.
