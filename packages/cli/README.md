# @ecf/cli — the `ecf` command line (composition root)

The CLI is the only package allowed to import every `@ecf/*` workspace package
(CONVENTIONS rule 4 exception): it composes providers → spotpick engines →
storage → control plane → node agent → woodpecker autoscaler, and implements
the Generic Job API client (§15/§21 M6) plus the cloud verification commands
(docs/VERIFICATION.md, §27).

No build step — Node ≥ 24 runs the TypeScript sources directly:

```bash
node packages/cli/src/main.ts --help
```

## Quickstart (zero config, no cloud, no credentials)

```bash
# terminal 1 — control plane: FakeProvider + FsBackend(.ecf/storage) + sqlite(.ecf/ecf.sqlite)
ECF_AGENT_SECRET=dev-secret-please-change ECF_ADMIN_TOKEN=dev-admin \
  node packages/cli/src/main.ts serve --dev

# terminal 2 — register this machine as a fixed pool node (§8.1)
ECF_ADMIN_TOKEN=dev-admin node packages/cli/src/main.ts pool register --node-id my-laptop --cpu 4 --mem 8

# terminal 3 — boot a pool agent for that node (signs the agent token with ECF_AGENT_SECRET)
ECF_AGENT_SECRET=dev-secret-please-change \
  node packages/cli/src/main.ts agent-boot --agent-id my-agent --node-id my-laptop --run

# terminal 4 — submit the demo job and watch it run (AC1)
ECF_ADMIN_TOKEN=dev-admin node packages/cli/src/main.ts submit examples/job.json
ECF_ADMIN_TOKEN=dev-admin node packages/cli/src/main.ts status <job_id>
ECF_ADMIN_TOKEN=dev-admin node packages/cli/src/main.ts logs <job_id> --follow
ECF_ADMIN_TOKEN=dev-admin node packages/cli/src/main.ts artifacts <job_id>
ECF_ADMIN_TOKEN=dev-admin node packages/cli/src/main.ts evidence <job_id>   # §19: why placed here
```

Without `ECF_AGENT_SECRET`, `serve` generates an **ephemeral** secret and warns:
agent tokens then do not survive a restart. Fine for a single dev session
(agents boot against the same process), not fine for anything persistent.

One-shot self-test of the whole loop (AC1 + AC2, in-process, ~5s):

```bash
node packages/cli/src/main.ts e2e          # human-readable check table
node packages/cli/src/main.ts e2e --json   # machine-readable
```

## Commands

| Command | Description |
|---|---|
| `serve [--dev] [--config f] [--host h] [--port p]` | Start the control plane (HTTP + background loops). `--dev` adds the FakeProvider. Graceful SIGINT/SIGTERM shutdown. |
| `agent [-- <flags>]` | Run a node agent (§11); env-driven (`ECF_CONTROL_PLANE_URL`, `ECF_AGENT_TOKEN`, `ECF_RUNTIME_BACKEND=process\|docker\|containerd`, …). Delegates to `@ecf/node-agent`. |
| `agent-boot [--node-id n \| --lease-id l] [--agent-id a] [--epoch e] [--run]` | Dev bootstrap: sign an agent token with the configured `agentSecret`, print exportable env lines, or `--run` the agent in-process. Pool workers use `--node-id`, elastic workers `--lease-id` (normally delivered via `LaunchSpec.user_data`). |
| `submit <file.json> \| --spec '<json>' [--cp url] [--token t]` | POST /v1/jobs. Idempotent by `(tenant, idempotency_key)` — replays print `(replay …)` (AC8). |
| `status <jobId>`, `jobs [--state X]` | Job status / listing. |
| `logs <jobId> [--follow] [--after N]` | Job logs; `--follow` polls `after_seq` every 1s until the job is terminal. |
| `cancel <jobId>` | Request cancellation (§15). |
| `artifacts <jobId>` | Artifact refs incl. sha256/size (AC10). |
| `evidence <jobId>` | Placement evidence, pretty-printed (§19): selected candidate, rejections grouped by stage ("why not the fixed pool?"), fallback chain, fixed-pool state, storage locality, network budget, estimated cost, runtime digest/cache-hit. |
| `offers --cpu N --mem G [--provider p]… [--region r]… [--billing spot,on_demand] [--hours h] [--top 10] [--check-stock] [--json] [--dev]` | Ranked market data straight from the spotpick OfferEngine (§20: cheapest expected total first, spot rerun factor included). No control plane needed. |
| `leases [--state X]`, `lease-release <id> --reason r` | Lease table; idempotent release (§17.6). |
| `pool list`, `pool register --node-id X --cpu N --mem G [--arch a] [--region r] [--name n]` | Fixed pool administration (register is admin-token gated). |
| `woodpecker scale [--config f] [--cp url] [--interval ms]` | Queue-driven autoscaler loop (§14/AC9): Woodpecker queue → desired agents → ECF leases → digest-pinned bootstrap → idle timeout → release. Audit trail entries print as they happen. SIGINT stops gracefully. |
| `verify offers --provider aliyun\|tencent [--region r]… [--cpu 2 --mem 4] [--hours h] [--out dir]` | **LIVE, read-only** (V1): collect + rank real offers, stock-check the top 3, write `v1-offers-{provider}.json` evidence. Zero cost, creates nothing. |
| `verify lifecycle --provider aliyun\|tencent [--region r] [--instance-type t] [--image-id img] [--ttl-minutes 35] [--billing spot\|on_demand] [--disk-gib 20] [--yes] [--out dir]` | **LIVE** (V2): end-to-end lease test on one real spot instance — write-ahead lease → acquire → idempotent re-acquire (AC8) → observe until running with **no public IP** (AC3) → renew (aliyun) / assert `unsupported` (tencent, documented deviation) → release → release-again (`not_found` = success) → GC list shows it gone. Step-by-step evidence to `v2-lifecycle-{provider}.json`. Cost guard: `--ttl-minutes` > 60 refused; prints the estimated cost and requires `--yes`. Best-effort release runs even on mid-run failure. |
| `verify cleanup --provider X [--deployment d] [--region r]` | List managed resources of ONE deployment (`ecf:managed` + `ecf:deployment` labels) and release the **expired** ones only. Never touches other deployments or unexpired resources (§17.5/§17.6). |
| `e2e [--keep] [--json]` | Local full-loop self-test (AC1+AC2): in-process control plane on 127.0.0.1, pool agent (ProcessRuntime), elastic overflow via FakeProvider. Same runner as `test/e2e.test.ts`. |
| `--help`, `help` | Usage. |

Exit codes: `0` success · `1` runtime error · `2` usage/validation error.
Global flags `--config`, `--cp`, `--token`, `--json` apply where meaningful.

## Environment variables

| Variable | Maps to | Notes |
|---|---|---|
| `ECF_DEPLOYMENT` | `deployment` | Resource-label/GC namespace (§17.2). Default `dev`. |
| `ECF_HOME_REGION` | `homeRegion` | Placement stage 3 + pool region default. Default `fake-east` (dev). |
| `ECF_AGENT_SECRET` | `agentSecret` | HMAC secret for agent tokens. **Required for real deployments**; generated ephemerally (with a warning) when unset. Must be identical on `serve` and `agent-boot`. |
| `ECF_ADMIN_TOKEN` | `adminToken` | When set, admin endpoints require `Authorization: Bearer` (pool register, woodpecker leases). CLI client commands send it automatically. |
| `ECF_DB_PATH` | `dbPath` | sqlite path or `:memory:`. Default `.ecf/ecf.sqlite`. |
| `ECF_STORAGE_ROOT` | `storage.root` | FsBackend root. Default `.ecf/storage`. |
| `ECF_STORAGE_SCHEME` / `ECF_STORAGE_BUCKET` / `ECF_STORAGE_REGION` | `storage.*` | `fs\|mem\|oss`. |
| `ECF_LISTEN_HOST` / `ECF_LISTEN_PORT` | `listen.*` | Default `127.0.0.1:8787`. Port `0` → ephemeral. |
| `ECF_ALLOW_ON_DEMAND` | `allowOnDemandFallback` | Placement stage 6 policy (§8.3). Default `false`. |
| `ECF_PROVIDER_ALIYUN` / `ECF_PROVIDER_TENCENT` / `ECF_PROVIDER_FAKE` | `providers.*` | Enable flags (`1/true/yes/on` vs `0/false/no/off`). Enabled cloud providers still need their credentials (below) or they are skipped with a warning. |
| `ECF_WOODPECKER_URL` / `ECF_WOODPECKER_TOKEN` / `ECF_WOODPECKER_AGENT_IMAGE` | `woodpecker.*` | Autoscaler inputs; the agent image MUST be digest-pinned `<image>[@tag]@sha256:<64hex>` (G3). |
| `ECF_CP_URL` | (client commands) | Control-plane base URL override for `submit/status/jobs/logs/…`. |
| `ECF_CONFIG` | (config search) | Config file path (searched after `--config` and `./ecf.config.json`). |
| `ALIBABA_CLOUD_ACCESS_KEY_ID` / `ALIBABA_CLOUD_ACCESS_KEY_SECRET` | provider-aliyun, OSS backend | Probed at composition; missing → provider skipped with a warning. |
| `TENCENT_CLOUD_ACCESS_KEY_ID` / `TENCENT_CLOUD_ACCESS_KEY_SECRET` | provider-tencent | Aliases `TENCENT_CLOUD_SECRET_ID` / `TENCENT_CLOUD_SECRET_KEY` accepted. |

Agent-side env (`ecf agent`): `ECF_CONTROL_PLANE_URL`, `ECF_AGENT_TOKEN`,
`ECF_AGENT_ID`, `ECF_ROLE`, `ECF_EPOCH`, `ECF_LEASE_ID`, `ECF_RUNTIME_BACKEND`,
`ECF_WORK_DIR`, `ECF_STORAGE_DIR`, `ECF_HEARTBEAT_INTERVAL_SECONDS`, … (full
list: `AGENT_ENV_MAP` in `@ecf/node-agent`).

## Configuration file

Search order: `--config <file>` → `./ecf.config.json` → `$ECF_CONFIG`.
Precedence: **file < env < programmatic overrides**. See
[`ecf.config.example.json`](../../ecf.config.example.json) at the repo root for
a runnable minimal example. Field reference (all optional; zod-validated):

```jsonc
{
  "deployment": "dev",              // label/GC namespace (§17.2)
  "homeRegion": "fake-east",        // placement stage 3 (§8.3)
  "agentSecret": "",                // empty → generated + warning (dev only)
  "dbPath": ".ecf/ecf.sqlite",      // sqlite file or ":memory:"
  "adminToken": null,               // bearer token for admin endpoints
  "listen": { "host": "127.0.0.1", "port": 8787 },
  "providers": {
    "fake": false,                  // deterministic in-memory provider (dev/e2e)
    "aliyun":  null,                // { defaultRegion?, provisionNetwork?, dryRun?, regions?, account? } | null
    "tencent": null                 // { defaultRegion?, spotDiscountFallback?, account? } | null
  },
  "storage": {
    "scheme": "fs",                 // fs | mem | oss
    "root": ".ecf/storage",         // fs backend root
    "bucket": null, "region": null, // oss
    "internal": true,               // oss: internal endpoint first (§10.3)
    "endpoint": null,               // explicit oss endpoint override
    "credentialTtlSeconds": 900     // task-scoped worker credentials (§16.3)
  },
  "allowOnDemandFallback": false,   // placement stage 6 (§8.3)
  "nodeImages": [],                 // published NodeImageRevisions (§7.5/§12, AC5)
  "activeNodeImageRevision": null,  // pin production to one revision (AC5)
  "woodpecker": null,               // { serverUrl?, token?, agentImage?, agentNamePrefix?, controlPlaneUrl?,
                                    //   minAgents?, maxAgents?, idleTimeoutSeconds?, leaseTtlSeconds?,
                                    //   scaleIntervalMs?, agentResources? { cpu?, memoryGib? } }
  "verify": {
    "reportsDir": "verify-reports", // evidence output directory
    "instanceType": null,           // default instance-type filter for verify lifecycle
    "imageId": null,                // default public image for verify lifecycle
    "region": null,                 // default verify region
    "ttlMinutes": 35                // default lease TTL for verify lifecycle (capped at 60)
  },
  "tuning": {                       // control-plane passthrough (tests/ops)
    "intervals": null,              // { schedulerMs, renewMs, observeMs, sweeperMs, poolMs, catalogMs }
    "heartbeatIntervalSeconds": null,
    "leaseTtlSeconds": null,
    "graceSeconds": null
  }
}
```

## Cloud verification operator notes (`verify`)

- **Credentials** are read from the environment only and are **never** written
  to logs or evidence; as a second line of defense, every sensitive env value
  (keys matching `KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL`) is masked out of the
  evidence JSON before it hits disk.
- `verify offers` is read-only and free. Run it first (V1).
- `verify lifecycle` creates ONE real spot instance for ≤ `--ttl-minutes`
  (hard-capped at 60) and releases it at the end — including on failure
  (best-effort release in `finally`) — and the provider-side AutoReleaseTime /
  TTL is the deadman backstop (§17.4). `--yes` is mandatory; the estimated cost
  is printed before acquiring.
- **Image**: lifecycle needs `--image-id` (or `verify.imageId` in the config) —
  a public image (e.g. Ubuntu/Aliyun Linux). The MVP provider ops do not export
  a public-image lookup, and production launches use the PINNED
  `NodeImageRevision` (AC5); this deviation is recorded in the evidence file.
- **Aliyun networking**: lifecycle enables `provisionNetwork` so a vSwitch /
  security group / key pair are auto-provisioned when missing (ECF-named
  resources, `ensureVSwitch`/`ensureSecurityGroup`/`ensureKeyPair`). Workers are
  created with `public_ip: false` and the evidence asserts no public IP (AC3).
- **Tencent renew** returns `unsupported` by design (CVM has no
  AutoReleaseTime) — the verification asserts this and records it as the
  documented §17.4 deviation (local reaper + sweeper backstop).
- Finish every cloud session with `verify cleanup --provider X` for both clouds
  and check the printed report shows no leftover managed resources (§27:
  resource leaks are release-blocking).

## Known deviations / wiring notes

- **W1 (worked around here, fix belongs upstream)**: `@ecf/node-agent`'s
  `HttpControlPlaneClient.sendLogs` posts `{chunks:[…]}` while
  `@ecf/control-plane`'s `POST /v1/agent/logs` expects a bare array — every log
  batch would 400 and be silently dropped. `src/workarounds.ts` rewrites the
  body on the wire (used by `e2e` and `agent`/`agent-boot`). Remove once the
  two packages agree.
- **Storage credentials**: the MVP `storageCredentialsFactory` mints
  task-scoped prefix credentials (`jobs/{job_id}/`) via `buildStorageCredentials`
  WITHOUT a real STS assume-role (the deployment account lacks
  `sts:AssumeRole` — docs/VERIFICATION.md). Swap in `issueTaskCredentials` with
  a live `StsAssumer` in `src/compose.ts` when permissions exist.
- `lease-release` / `woodpecker scale` target the control-plane woodpecker
  surface: `GET|POST /v1/woodpecker/leases` and `POST /v1/leases/:id/release`.

## Development

```bash
cd packages/cli && ../../node_modules/.bin/tsc --noEmit -p tsconfig.json   # typecheck
cd ../.. && ./node_modules/.bin/vitest run --project @ecf/cli              # unit + e2e tests
```
