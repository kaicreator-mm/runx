# CQ00 — baseline harness and local-validation handoff

Status: SOURCE TOOLING CANDIDATE, NOT VALIDATED. Issue #560. Current READY dispatch: runx-v0.6.1-CQ00-web-builder-r2.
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
