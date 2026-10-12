# Q03 (#310) run-20261012-r2 — real CJ02 WSL terminal evidence

Subject: `version/v0.5.1@7d3e3e8fd2e632367c4ff5db7a92a576d4992c1d` (byte-verified worktree HEAD)
Host: WSL2 Ubuntu (uid 0), node v24.21.0 (/usr/local/bin), docker 29.1.3 (server linux/amd64), buildx 0.30.1, nftables 1.1.6 — the RT002 dispatch tuple.
Run id: `localval-q03-310-20261012-zcode-win32-wsl` (claim posted before work: kaicreator-mm/runx#310, comment 6112320361).

## Verdict

**CJ02 W4/Q03 = FAIL (routed product defect, isolated).** Everything up to and
including the verified READY RuntimeRevision, the full signed admission chain
(U03 SSR → A01 → C02 → K01), K01's atomic persistence invariants, idempotency
semantics, and the whole negative matrix behave exactly as the frozen pack
demands — on REAL sockets, REAL buildx, REAL registry:2, REAL sqlite, and a
REAL gated worker process. The terminal leg (registered worker executes the
build-created revision to a real terminal) is **unreachable because of one
product defect**, isolated to the exact line below.

## The routed defect (isolation evidence included)

Chain (every step reproduced live in this run):

1. `RuntimeRevisionService.verifyAndCommitReady` hardcodes the committed
   revision's `requirements: { kernel_min: null, libc: null }`
   (`packages/control-plane/src/runtime-revisions.ts:470`). The build request
   DTO has no requirements field, so through the REAL build path
   (`POST /api/v1/builds` → buildx → push → independent verify → READY) the
   libc fact can never be provisioned.
2. K01 `claimJobWithReference` puts the immutable publication bytes into the
   job spec (`spec.runtime = { image: repository, digest: manifest_digest }`,
   `packages/control-plane/src/store/sqlite.ts:3667`) — correct.
3. `agent-gateway.buildAssignment` resolves the RT003 projection through the
   composition `runtimeRegistry` → `projectRuntimeRevisionDescription`, which
   refuses `requirements.libc == null` (`packages/contracts/src/runtime-revision.ts`,
   "if (record.requirements.libc == null) return undefined").
4. `assignment.runtime == null` ⇒ `revisionBackedJobLane.resolve` returns null
   ⇒ the job takes the LEGACY lane; the legacy lane with a configured gate
   refuses any non-process backend before Running
   (`packages/node-agent/src/runner.ts:317`): "network gate requires the
   process backend (container netns join is not proven in this pack)".
5. Every CJ02 job created from a real Dockerfile build therefore lands
   `Failed` on a gated docker worker — persisted honest Failed, never a
   fabricated terminal, and the enforcement binding rows record the refusal.

Isolation (same run, same stack, `04-isolate.log`, `raw/iso-*.json`): with the
identical production chain (A01 → C02 → K01 → scheduler → REAL gated-OCI
worker, `ECF_RUNTIME_BACKEND=docker`, digest-pinned holder, N001 netns gate)
and a revision whose `requirements.libc` IS provisioned (registered through
the composed production `registerPrebuilt`, whose own verifier re-observed the
manifest against the live registry — harness-initiated non-claim), the worker
executed the job to **Completed** with streamed stdout markers and a collected
artifact. Leg A of the same A/B (job against the REAL build-created revision,
`libc:null`) failed exactly as the pristine journey does. The defect is thus
pinned to the single hardcode in (1); no source changes were made.

## What passed (real, not mocked)

- RT002 real-tuple suite: **8/8** (`02-rt002-real-tuple.log`, `rt002-record.json`)
  — P3 build (target+ARG+.dockerignore, in-run buildx 0.30.1 identity), P4
  retrieval by digest + cold pull, P6 authenticated push via credentials_ref +
  anonymous fail-closed (PUBLICATION_AMBIGUOUS), N6 build failure, N7 context
  sensitivity, F1 dead-registry pre-invocation PUSH_FAILED + sabotaged-verify
  PUBLICATION_AMBIGUOUS, F2 backend unreachable, F3 staging cleanup.
- Real journey (`03-drive.log`, 23/31; the 8 FAILs are the defect leg above
  plus one environmental spawn flake, see "Deviations"):
  - real tar context upload (sha256 readback) → real buildx build → push →
    `PUBLISHED` (`sha256:3b7de79d…` family per run) → independent registry
    retrieval by digest (docker-content-digest match) → READY RuntimeRevision
    with `publication.complete/platform_verified=true`.
  - U03 SSR GET `/workloads/new?revision_id=…` renders the verified-READY gate
    (`data-verified-ready="true"`); U03 SSR form POST → signed A01 → C02 →
    K01 → 202 created, job `Queued` (response never claims a terminal).
  - Idempotency: U03 re-submit same key → same job, created=false flash; A01
    identical retry → 202 created=false same job_id; changed intent same key →
    typed 409 conflict. Single-attempt admissions throughout (the #320 clock
    alignment holds: `attempts=[202]`).
  - Negatives, all typed AND zero-mutation (sqlite forensics `04-sqlite-forensics.json`):
    foreign-tenant revision 404 not_visible; wrong-channel admin 401 at the CP
    verifier; viewer 403; caller-supplied digest field 400 invalid_request (K2:
    the client never asserts image identity); expired assertion 401; identical
    assertion replay 401 (single-use nonce); registry down → build FAILED
    pre-publication (`runtime_build_operations` row FAILED, no revision row).
  - n-disconnect: worker SIGKILLed → job accepted (202 Queued) → 30s with no
    live worker stays NON-terminal (Acquiring) → expired fixed-pool lease is
    RELEASED by the sweeper without touching the job (cleanup persisted, no
    fabricated terminal) → the SAME-lease worker reconnect delivers the
    Acquiring job on heartbeat (product behavior confirmed) — it then fails on
    the routed defect like every revision-backed job.
  - Boundary: second CP on the same K01 file refuses startup (single-active);
    CP listener loopback-only (`ss` evidence); ECF_TENANT env poison refuses
    startup (passed in 3 of 4 attempts — see Deviations).
  - SQLite invariants: 5 idempotency keys → exactly 5 jobs + 5
    `job_revision_bindings` (distinct accepted-intent fingerprints) + 5
    `runtime_consumer_references` (single retained ref each); negatives and
    replays created zero rows.

## Deviations / honest notes

- `n-net-refused` (gate-deny of a live host endpoint from the job netns) could
  not reach the workload stage — the job fails in prepare on the routed
  defect, so the wget markers never exist. NOT_RUN-deferred, not PASS.
- `n-boundary` ECF_TENANT-poison spawn flaked once (no exit within 45s under
  concurrent module imports from /mnt/c); the same oracle passed with exit 2 +
  typed error in three other runs of this run-id family (03-drive.log of the
  prior attempts, and the e2e-w01 precedent). Counted as FAIL in this log.
- The isolated worker journey (leg B) is ISOLATION EVIDENCE ONLY and is not a
  substitute PASS for the pristine CJ02 terminal.
- pids, secrets (agent secret, assertion secret, admin bootstrap password)
  lived only in `/root/q03-run` (native fs) and are redacted from committed
  configs (`raw/cp-config-redacted.json`, `raw/docker-config-redacted.json`).
- The throwaway registries (anon :5000 + htpasswd :5001), buildx builder, DNS
  fixture and egress-probe fixture were destroyed after the run
  (`06-teardown.txt`).

## Files

- `01-preflight.txt` — tuple identity + host convergence
- `02-rt002-real-tuple.log`, `rt002-record.json` — RT002 8/8 + machine record
- `03-drive.log`, `steps.tsv`, `raw/` — the real journey + negative matrix
- `04-isolate.log`, `raw/iso-*.json` — the defect isolation A/B
- `04-sqlite-forensics.json` — physical sqlite snapshot after CP shutdown
- `05-postmortem.txt`, `06-teardown.txt`, `host.txt`, `run-result.txt`
- `SHA256SUMS` — sha256 of every committed file's bytes (65 files)
