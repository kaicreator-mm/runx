# verify/v0.6-security-api — Q01 (#356) real security/API authority evidence

## Binding

| field | value |
|---|---|
| Task | #356 Q01 security/API authority qualification |
| Claim | `Q01VAL-20261012T164052Z-676FBC1` (posted on #356 before any test) |
| Source baseline | `planning/v0.6-task-dag` @ `676fbc1bf8c38c13c0e96ef8582e0c9a267eb4d6`, tree `bccda136fe16f56e284929e3ae0a9d683aad9bd1` (re-read live at claim; unchanged) |
| Source writes | none — read-only validation |
| Host | Windows 11 x64 10.0.26300, Node v24.21.0, pnpm 10.15.1 (corepack pin) |
| Date | 2026-10-12T16:50–16:57Z |

## What ran (real environment)

Isolated **real deployment**: the production `createControlPlane` composition
(Fastify HTTP server, SQLite store, X01 v0.6 command routes, shared HMAC
assertion channel) and the production `createAdminServer` (sessions, per-session
CSRF) were booted on real `127.0.0.1` TCP sockets and driven **only** through
real `fetch()` HTTP calls — no fastify `inject`, no in-process handler calls.

Harness: `e3-real-deployment.mts` (this directory; imports the read-only
sources by relative path, injects only fakes the server API itself defines:
`makeHarness` test engines, `runtime.sshKeys` handle).

```
node --experimental-transform-types verify/v0.6-security-api/e3-real-deployment.mts
```

## Oracle results — `ALL_ORACLES_PASS` (see events.ndjson / e3-result.json)

| # | oracle (Issue #356 / D-04 / CJ1 / CJ8) | observed |
|---|---|---|
| O1 | signed foreign tenant, direct CP | HTTP 403 `forbidden`, jobs 0→0 |
| O2 | same-deployment same-tenant positive | HTTP 200 OK / `ADMITTED`, jobs 0→1 |
| O3 | HTTP/MCP transport equivalence | identical `resource_ref` via both transports, one new Job |
| O4 | command idempotency (fresh nonce) | same `resource_ref`, no second Job |
| O5 | viewer role | body `DENIED`, zero effect |
| O6 | nonce replay | first 200, replay HTTP 401 `unauthenticated`, single effect |
| O7 | signed body tamper | HTTP 403 `forbidden`, zero effect |
| O8 | forbidden authority (docker.sock / Bearer / private key / provider_secret key / nested foreign tenant) | all 5 probes HTTP 403 `forbidden`, zero effect |
| O9 | Admin signed transport (subject-bound) vs real CP gateway | admitted `ok=true`; on-wire subject swap → `ok=false code=unauthenticated` |
| O10 | Admin session user-auth + CSRF | wrong CSRF → 403 & 0 effects; missing CSRF → 403 & 0 effects; valid CSRF → effect recorded exactly once |
| O11 | v0.6 without shared assertion channel | HTTP 503 `unavailable`, zero effects (fail closed) |

## Named suite runs (exact-tree confirmation, Windows host)

| command | result |
|---|---|
| `pnpm --filter @ecf/control-plane test` | first pass 641P/1F/32S; **rerun 642P/32S exit 0** |
| `pnpm --filter @ecf/admin test` | **130P/4S exit 0** |

Flake disclosure: the single first-pass failure was
`test/store-single-active.test.ts > D003 > T02` (bounded-busy SQLite
error-class timing; real multi-process lock test). Isolated rerun of the same
file: T02 **passes**, T08 (the X01-disclosed timing-sensitive case) fails
instead; full-suite rerun exits 0 at exactly the X01-recorded counts. File is
D003-domain, exists at merge base, untouched by v0.6 lanes — judged a
machine-load timing flake, not a v0.6 defect. Logs:
`suites/control-plane-vitest.log`, `suites/store-single-active-isolated.log`,
`suites/control-plane-vitest-rerun.log`, `suites/admin-vitest.log`.

## Disposition

`QUALIFIED` — every oracle the issue names (direct CP valid-signed foreign
tenant, HTTP/MCP/Admin equivalence, role/CSRF/idempotency, docker.sock / raw
host / provider-secret forbidden zero-effect, same-deployment positive) was
executed against the real composition at the bound SHA and passed with
recorded evidence. Release qualification remains a separate gate (Q07).
