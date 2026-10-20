# CQ00 — baseline harness and local-validation handoff

Status: SOURCE TOOLING R2 REPAIR CANDIDATE, NOT LINUX VALIDATED. Issue #560. Current READY dispatch: runx-v0.6.1-CQ00-web-repair-r2 (generation 3); older builder/repair commands are historical.
Initial integration SHA: 60c442f9cf4e897e16965ba867303ea2f1cae42c.
R2 Execution Pack commit: 55cb1372b125b907744f9875d288a059eb2a7647.
ADS v4.14 pin: 584512e8566408bed479192753c12a036309d277.
Implementation PR must target version/v0.6.1. No product, package, lock, CI or external cloud edits permitted.

## Local validator commands (only on an admitted candidate)

Run on clean nonroot Linux using the actual child Node 24 and pnpm 10.15.1 with dependencies from the frozen lock. Before each run capture git HEAD/tree, git status, uid, OS/kernel, PATH, node/pnpm versions, profile, command and real exit code.

    node scripts/quality/cq00-ast.mjs --output verify/v0.6.1-baseline/cq00-source-inventory.json
    node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-io.test.ts
    CQ00_SCALE=100 node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-sqlite.test.ts
    CQ00_SCALE=1000 CQ00_ACQUIRING=100 node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-sqlite.test.ts
    CQ00_SCALE=10000 CQ00_ACQUIRING=100 node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-sqlite.test.ts
    CQ00_IO_SCALE=10000 node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-io.test.ts

Use a disposable source worktree and test root. Report any timeouts and unsupported platform cases as BLOCKED or NOT_RUN, never inferred PASS.

After the local Validator has started an isolated real Admin with a disposable authenticated test identity, the external-process same-Admin scan/responsiveness driver is:

    CQ00_TEST_ADMIN_TOKEN=<test-only-token-in-local-env> node scripts/quality/cq00-admin-probe.mjs --base http://127.0.0.1:<local-port> --count 30 --timeout-ms 2500

Do not place real tokens in chat, command transcripts, GitHub files or raw stdout; set CQ00_TEST_ADMIN_TOKEN or CQ00_TEST_ADMIN_COOKIE through the local validator's secret-safe environment injection. No Admin server is started by this driver. The external driver bounds response body reads (2 MiB), each request wall-clock timeout, loopback endpoint and prohibits redirects; it measures the same Admin process /storage call while /api/v1/me is polled. Unauthorized status, unsupported /storage route or missing test identity must be reported as invalid fixture/BLOCKED, not a performance PASS.

## Probe truth boundaries

- cq00-ast.mjs: deterministic TypeScript AST inventory, direct function branchSites excluding nested functions, import graph; NOT cyclomatic complexity, code coverage or correctness.
- cq00-sqlite.test.ts: true product SqliteStore and RuntimeRevisionService, legal persisted revisions, OCI assignment guard and ambiguity, raw p50/p95, parsed rows, memory, actual SQLite schema query plan. Offline build backend and verifier are synthetic external ports only; not registry qualification.
- CQ00_ACQUIRING=100 repeats the actual resolver; it is not an E2E 100-Job heartbeat/reaper check. Local Validator separately runs real gateway/reaper integration and reports its result.
- cq00-io-fixtures.mjs and cq00-io.test.ts: safe temporary directories, 1k/10k entries, depth33, local symlink/EACCES, large reports, local 200/400/slow/refused HTTP and actual CpClient calls against loopback. Does not prove Admin /storage or /api/v1/me behavior.
- The local Validator must separately measure an actual authenticated Admin /storage call while polling /api/v1/me in the SAME process and exercise real CP requests. Enforce an external process watchdog: an in-process timer cannot interrupt a synchronous blocking Admin scan.

## Baseline failures, not CQ00 acceptance failures

Existing synchronous unbounded disk inspection / wrong partial-zero results are CQ07A/B baseline observations; refused listener incorrectly healthy is CQ08; missing whole-response CP deadline and incorrect mutation UNKNOWN projection are CQ09. Record each as BASELINE_EXPECTED_KNOWN_FAIL with raw result, downstream owner and exact tested SHA. Do not fix product code or waive future fixed-behavior CQ11 acceptance under CQ00. Unexpected tenant/path/secret leak, unauthorized external effect or data integrity loss must be escalated to controller.

Performance is observation only. Record comparable cold/warm p50 and p95, query and parsing counts, heapUsed/RSS and raw samples; recommend three interleaved runs, five warmups and 30 measurements per dataset. No timing PASS before real nonroot Linux, product baseline and comparable final run. Do not expose credentials, signed URLs, private payloads or user storage.

Source-level checks performed by Web must be distinguished from the local Validator's exact-SHA test/benchmark evidence. Review is recommended, not automatically mandatory; controller owns merge authorization. No results in this README imply the commands were run.


## CQ00 R1/R2 repair — reproducible, executable matrix and safety model

R0 review: PR #579 comment-6286035754. Do not modify product/package/lock/CI to make tests pass.

1. CQ00-01 / T02 collection: scripts/quality/vitest.config.ts explicitly aliases source @ecf/contracts and @ecf/network; root workspace need not declare the dependency. Run the real Node24 frozen-pnpm Vitest command below; only a passing real command can close this regression.
2. CQ00-02 / T05 driver integrity: scripts/quality/cq00-io.test.ts now tests malicious 302 to off-origin without following, oversize body returning body-limit, rejects https/credentials/nonlocal URLs and asserts zero off-origin fetch attempts. Driver uses manual redirects, abort and a 64KiB streaming cap.
3. CQ00-03 / T02–T03: real SQLite test now includes Dockerfile BUILDING/pending after guarded Store revision transition, matching prebuilt that stays unmanaged, and bounded injected Store unavailable. First-call before five warmups recorded separately from 30 warm-only samples; first-call does NOT prove OS-cache cold. Run scale 100, 1000, 10000 separately and retain raw output. Compare independent runs only with exact equivalent runtime and datasets.
4. CQ00-04 / T04–T05: actual Admin auth + configured reportsDir is covered by cq00-admin-product.test.ts using disposable SQLite/reports paths. Actual CpClient health, refused listener, POST slow-headers/slow-body external-abort and one mutation each are in cq00-io.test.ts. Actual fixed-root /storage integration is ONLY in cq00-admin-storage.test.ts, gated by an isolated container mount; ordinary tests skip it. The external-process Admin watchdog observes actual same-process /storage vs /api/v1/me, not toy fetch. R0 product defects may be baseline expected-known-fail; driver safety failures never become expected-known-fail.

### Repeatable source test and real-product execution table

Profile | Runnable command / driver | Actual runtime evidence
--- | --- | ---
T00 AST | node scripts/quality/cq00-ast.mjs --output verify/v0.6.1-baseline/cq00-source-inventory.json | local Validator captures exact SHA and command exit
T01 node/host | git rev-parse HEAD; git rev-parse HEAD^{tree}; git status --porcelain; id -u; uname -a; node -v; pnpm -v | local nonroot Linux, exact child PATH, Node24 and pnpm10.15.1
T02 Store 100 | CQ00_SCALE=100 node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-sqlite.test.ts | real Store/Service, schema-valid READY+BUILDING+prebuilt, 0/1/2/3 match, foreign guard, read failure
T02 Store 1k | CQ00_SCALE=1000 CQ00_ACQUIRING=100 node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-sqlite.test.ts | actual schema/index EXPLAIN, A=100 resolver calls (NOT full 100-job gateway)
T02 Store 10k | CQ00_SCALE=10000 CQ00_ACQUIRING=100 node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-sqlite.test.ts | actual 10k Store + exact sample/timeout result
T03 first/warm | 3 separate equivalent T02 process invocations with 5 warmups/30 samples, preserve full CQ00_SQLITE_BASELINE and QUERY_PLAN lines | first-call after load and warm calls, never OS-cold unless proved
T04 reports and Admin auth | node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-admin-product.test.ts | real createAdminServer + AdminStore/SQLite, authenticated /reports, >1MiB synthetic report and /api/v1/me
T04 storage scan | CQ00_STORAGE_ISOLATED=1, rootless/isolated container recipe below; run cq00-admin-storage.test.ts under external process timeout | real fixed-root /storage, bound disposable jobs/evidence fixture, same-process /api/v1/me concurrently, no host storage
T05 transport + CpClient | node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-io.test.ts | actual CpClient and synthetic local server under controlled slow header/body/refused/mutation count; NOT whole-product deadline acceptance
T05 actual Admin | cq00-admin-probe.mjs invoked by cq00-admin-storage.test.ts in isolated container | real same-process Admin responsiveness with per-request external wall-clock deadlines
T06 toolkit checks | targeted Vitest commands; node --check scripts/quality/cq00-*.mjs; pinned project typecheck (when applicable) | local actual exits, no fake PASS from GitHub source readback
T07 closure reuse | CQ11 future candidate repeats the same inputs and tooling, including actual gateway/heartbeat/reaper and Admin/CP as applicable | NOT_RUN in CQ00; no cyclic gate

### Hardcoded /var/lib/ecf/storage — isolated container, never host remap

The current product hardcodes /var/lib/ecf/storage. Mounting that directory directly on a host is forbidden; DO NOT mkdir, chown, bind-mount, overwrite, chmod or scan a real host /var/lib/ecf/storage. If a rootless or dedicated disposable container with a *distinct read-only* fixture volume is not available, mark the storage E2E profile BLOCKED, not PASS. No product source may be edited to add a test-only path.

On a **nonroot Linux** Build Host with an already-pulled Node24 image selected by CQ00_NODE24_IMAGE (no automatic pull), and frozen dependencies already installed in a disposable checkout, an isolated container recipe is:

    test -n "$CQ00_NODE24_IMAGE" || exit 1
    test "$(id -u)" -ne 0 || { echo CQ00_NONROOT_REQUIRED >&2; exit 1; }
    ROOT=$(node scripts/quality/cq00-product-storage-fixture.mjs 10000) || exit 1
    trap 'chmod 0700 "$ROOT/jobs/cq00-job/logs" 2>/dev/null || :; rm -rf -- "$ROOT"' EXIT
    timeout 150s docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" --mount "type=bind,src=$PWD,dst=/work,readonly" --mount "type=bind,src=$ROOT,dst=/var/lib/ecf/storage,readonly" --tmpfs /tmp:rw,nosuid,nodev,size=512m --workdir /work --env CQ00_STORAGE_ISOLATED=1 --env HOME=/tmp --env XDG_CACHE_HOME=/tmp/cq00-cache --env TMPDIR=/tmp --entrypoint sh "$CQ00_NODE24_IMAGE" -c 'node scripts/quality/cq00-runner-preflight.mjs && node node_modules/vitest/vitest.mjs run --configLoader runner --config scripts/quality/vitest.config.ts scripts/quality/cq00-admin-storage.test.ts'

**Preflight/loader note:** Pinned Vite 8's default bundled TypeScript-config loader writes `node_modules/.vite-temp` before `cacheDir` is read; making `cacheDir` a /tmp path alone is insufficient on readonly source. The Docker command therefore uses the supported Vitest/Vite `--configLoader runner` loader, which processes config on the fly rather than writing a bundled config beside node_modules. This is a required runnable-path preflight, **not an observed container PASS**. `cq00-runner-preflight.mjs` checks nonroot Linux Node24, both readonly mounts, the disposable sentinel, frozen Vitest installed, and CLI `configLoader` availability before any test. HOME, TMPDIR and cache are writable only on the bounded /tmp tmpfs; source and product storage stay readonly. If `runner` is missing or any dependency still attempts a readonly source write, report `ENVIRONMENT_BLOCKED` with real command/exit and do not change package/lock or weaken mounts. The separate WSL dependency-install EACCES remains controller-owned, not fixed by this config option.

Use an approved equivalent rootless Podman configuration where Docker isn't supported. Run in an external 150-second watchdog; an in-process Node timer cannot interrupt a synchronous scan. Before executing, ensure the image is locally available, versioned and has Node 24, frozen dependencies are available inside /work, the container has its *own* mount namespace and no network, and the fixture root is a newly generated OS tmp path. The test itself verifies container marker and /proc/self/mountinfo for the distinct bind. For EACCES, run nonroot; a root container invalidates the permission negative case. The fixture generator creates jobs/{id}/artifacts, evidence, a read-only link inside the root and chmod-000 directory, plus the sentinel. Clean up the fixture in the shell trap even on failure.

**Security gates:** Never expose Admin session secrets in logs; the product storage test supplies generated bootstrap/session only to the child process environment. Do not run this suite on a production Admin/CP or shared /var/lib/ecf/storage. Any unexpected path/tenant/secret leakage is security-escalation, not an expected CQ07 known-fail.

**Cold/warm meaning:** T03 first_call_ms is just the first resolver call on the already-filled open Store; warm raw_ms follow 5 warmups. No numeric performance threshold or final OS-cold assertion is encoded. If using a new process/dataset for an independent cold profile, capture its true runtime, cached-state caveats and comparable raw records. Product reaper/actual 100 concurrent Acquiring Jobs are not implied by the resolver-amplification test; Local Validator must independently run/instrument that profile or explicitly report BLOCKED.

All commands above are required *execution instructions*, not claims they passed. This Web repair has no nonroot Linux/Vitest/SQLite timing evidence. Independent exact-HEAD R1 reviewer and local Validator determine final verdict. Existing CQ07/08/09 broken behavior is recorded truthfully and not fixed in this Task.

## R2 review repairs — storage evidence protocol

- CQ00-R1-01: the child Admin probe now retains **bounded and secret-free** before/during/after raw timing/status, p50/p95, timeouts and errors; parses only whitelisted real product card labels/values from the authenticated /storage HTML, never raw HTML/cookies/tenant IDs. `fixture_validation` fails closed for 401/403/404, redirects, missing /api/v1/me identity, truncated responses, wrong route or unavailable synthetic storage root. An **externally timed-out actual storage scan** is classified `BASELINE_EXPECTED_KNOWN_FAIL_TIMEOUT_NO_AGGREGATE` only if before/after authentication/route checks succeed. Run negative tests in `scripts/quality/cq00-admin-probe-integrity.test.ts` before claiming an interpreted aggregate; unexpected security/data loss is not an expected failure.
- The product storage fixture now contains depth=33 under counted artifacts, an inner symlink, chmod-000 `jobs/cq00-job/logs` with one file, and `.cq00-fixture.json` enumerating expected counts/cases. Capturing visible cards and differences with the fixture inventory is **not evidence** of chmod/EACCES actually firing or a complete scan: keep permission/symlink claims `FIXTURE_CREATED_NOT_BEHAVIOR_PROVEN` unless the Local Validator separately establishes their actual runtime effect.
- CQ00-R1-02: readonly-source run uses `--configLoader runner` and an explicit shell/container preflight; the old bundled loader was non-runnable under readonly /work despite a temporary cacheDir. No writable source, package/lock or CI edits.
- CQ00-R1-03: ADS `ai-dev/event-v2` IMPLEMENTATION_READY needs `data.validation` and `next_state`; this repair's successor event supersedes the earlier incomplete handoff without deleting evidence, and **distinguishes the independently observed R1 Windows Node24 exit0 from the Web-author's NOT_RUN**. R2 candidate must be retested by independent Reviewer/Validator at its exact new SHA.

Existing local environment failures (Linux frozen dependencies EACCES on Windows-backed FS) are `ENVIRONMENT/toolchain BLOCKED`. No repeated unchanged install attempts, no relaxation of mount safety, and no product CQ07/08/09 behavior changes.
