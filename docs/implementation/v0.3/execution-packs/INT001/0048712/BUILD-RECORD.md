# INT001 — BUILD-RECORD (convergence JIT, exact base 0048712)

Builder: LOCAL BUILDER subagent (operator-authorized dispatch, 2026-10-01).
Branch `task/v0.3-INT001-convergence` from the pack base `df8976e` (pack on
product base `0048712`). Builder does NOT self-review/merge/push.
Status after build: **BUILT_AWAITING_FRESH_INDEPENDENT_REVIEW**.

## Build commits (one concern per commit)

| commit | concern | what |
|---|---|---|
| `8224a4c` | E3-2 host network provisioning | `HostNetworkProvisioner` (idempotent sysctl `net.ipv4.ip_forward=1` + persistence + nft `ip ecf_nat/postrouting` MASQUERADE for `10.221.0.0/16`, repo comment idiom `ecf:job-nat`, structural `nft -j` readback) at the node-agent seam; `ProvisionedGateBoundary` re-converges before EVERY gate prepare; `main.ts` converges before the loop registers (fatal clear error, no opt-out). Tests INT-U1/U2/X1/X2 (16 new). |
| `aac9f13` | DNS readiness probe composition | `ECF_GATE_DNS_PROBE_NAME` / `ECF_GATE_DNS_PROBE_EXPECT_A` on the agent env path (`AGENT_ENV_MAP` + `dnsProbeFromConfig`), consumed by `main.ts`'s GateRuntime — the "downstream consumption" N002 left open (without it NO gated job could pass readiness on the real entrypoint, because CP `GateConfig.resolverIps` is required and an unprobed resolver refuses). Absent = unchanged fail-closed refusal. |
| `2efa39d` | Critical Journey fixtures | `packages/cli/test/critical-journeys.test.ts` (+ vendored fake-kernel fixture): J1 gated happy path incl. stop/restart cycle and single-active/duplicate-authority refusals (U3/U4/X4); J2 CP-restart-during-active-assignment (X3); J3 admin bootstrap fail-closed (X5). |
| (this commit) | integration docs | BUILD-RECORD (authority matrix, ordering notes, INT-E3R disposition) + `INTEGRATION-CONFIG-PATH.md`. |

## Authority matrix (recomputed against the LIVE tree)

One owner per concern; every path below verified to exist at HEAD and to be
the ONLY writer of that concern's state (checked by grep over `packages/*/src`).

| concern | owner (task) | authoritative paths (live tree) | single-owner evidence |
|---|---|---|---|
| Lease / assignment lifecycle | E002 | `packages/control-plane/src/leases.ts`; `packages/control-plane/src/scheduler.ts` (placement); `packages/control-plane/src/store/sqlite.ts` (lease/assignment rows) | only `leases.ts` mutates lease state; assignment rows written only by scheduler/gateway store calls |
| Delivery admission / dedupe | E002 | `packages/control-plane/src/agent-gateway.ts` (`nextAssignment` redelivery window, `markAssignmentDelivered`); `packages/node-agent/src/runner.ts` (`admitted` ledger, fingerprint conflicts) | exactly one redelivery rule (CP: delivered→redeliver only while `Acquiring`) + exactly one agent-side admission ledger |
| Image / provenance | I001 | `scripts/inject-alpine-local.sh`; `scripts/image/*` (trust, seal, validate); `packages/control-plane/src/config.ts` (`NodeImageRegistry`); `packages/control-plane/src/store/sqlite.ts` (`seedNodeImageRegistry`/`registerNodeImageRevision` — durable authority); `packages/cli/src/node-images.ts` (admin-initiated build composition) | registry mutation funnels through the D002 persistence hook; the image build script is the only provenance producer |
| Network gate (per-job netns) | N002 | `packages/network/src/job-gate.ts` (frozen compiler/verifier), `gate-runtime.ts` (orchestrator), `gate-watchdog.ts`, `policy.ts`; `packages/node-agent/src/gate.ts` (`ProductionGateBoundary` adapter); `packages/control-plane/src/agent-gateway.ts` (`buildGateIntent` — the ONLY gate-intent producer; sole writer of `enforcement_bindings`) | binding rows written only by `agent-gateway.ts`; compile/verify only in `@ecf/network`; blob SHAs unchanged by INT001 (see INT-E3R below) |
| Host network provisioning (E3-2 convergence — NEW owner) | INT001 (recorded under N002's E3 registry entry) | `packages/node-agent/src/host-provision.ts`; wiring `packages/node-agent/src/main.ts` | only file in the repo that touches `ip_forward`/MASQUERADE state; no other pack claimed it (E3-2 finding: "owned by no pack") |
| Gate DNS readiness probe config | N002 semantics / INT001 composition | `packages/node-agent/src/config.ts` (`AGENT_ENV_MAP`, `dnsProbeFromConfig`); consumed in `packages/node-agent/src/main.ts` | one config path (agent env); NOT part of the compile input (policy_revision unaffected); CP `GateConfig` (control-plane/src/config.ts) stays the sole topology/enforcer authority |
| Store / single-active | D003 | `packages/control-plane/src/store/sqlite.ts` (`acquireSingleActiveLock`, `SqliteSingleActiveError`, schema); `packages/control-plane/src/store/schema.ts` | the lock is acquired exactly once, inside `SqliteStore` construction, before schema |
| Admin bootstrap / auth | S001 | `packages/admin/src/users.ts` (`ensureBootstrapAdmin`, scrypt, sessions); `packages/admin/src/server.ts` (`createAdminServer` fail-closed construction, `main()` exit-on-error) | single bootstrap entry; no `admin/admin` fallback anywhere (grep) |
| Woodpecker env / bootstrap | W001 + #97 | `packages/woodpecker/src/bootstrap.ts` (`BootstrapSpec`, reserved env-key rules); `packages/control-plane/src/woodpecker.ts` (`WoodpeckerService`, `renderWoodpeckerPoolCommand` — the CP-side launcher consuming that spec) | producer/consumer split, not duplicate ownership: the env-key vocabulary is owned by `@ecf/woodpecker`, the CP only renders it into the launch command |
| Autoscaler | W001 | `packages/woodpecker/src/scaler.ts` (`AutoScaler`, `AutoScalerConfig`); `packages/cli/src/ci-scaler.ts` (in-process composition root handle — only the CLI may import `@ecf/woodpecker`) | scale decisions only in `scaler.ts`; CLI composes |
| Worker bootstrap (image seam) | I001 | `scripts/inject-alpine-local.sh` (+ OpenRC units in-guest); consumed downstream by `packages/node-agent` at runtime | INT001 deliberately did NOT touch the script (see seam choice below) |

**No-duplicate-owners verdict: PASS.** The only NEW authority introduced by
this pack is host-network provisioning (previously owned by NO pack — that was
the E3-2 defect). It is recorded here as an INT001-owned convergence output
that downstream VAL001 must validate on a real worker host.

## Seam choice for E3-2 (disclosed per the contract)

**Chosen: node-agent first-boot/startup + per-prepare re-convergence, NOT an
I001 image rebuild.** Reasons: (1) the I001 image is a frozen, provenance-sealed
artifact — a rebuild would reopen the I001 chain and still could not detect
post-boot drift (reboot with lost sysctl, operator rule flush); (2) host
network state is runtime-drift-prone and must be re-verified before gate
admission, which only the agent can do; (3) the contract names node-agent
startup as preferred. `scripts/inject-alpine-local.sh` is UNTOUCHED. The
provisioned state is exactly the E3-validated state (e3 raw/27, raw/28): sysctl
`net.ipv4.ip_forward=1` and nft `table ip ecf_nat { chain postrouting { type
nat hook postrouting priority srcnat; policy accept; } ip saddr 10.221.0.0/16
oifname != "lo" masquerade }` — plus the repo's comment idiom `ecf:job-nat` so
presence is verified structurally from live `nft -j` readback. Real-kernel
proof of the PROVISIONER module is VAL001-class (the E3 evidence proves the
STATE is what beyond-local delivery needs; the injected-seam tests prove the
orchestration).

## Config / migration ordering notes (one authoritative path per key)

Startup order enforced by construction, verified by J1/J2:

1. **CP start**: `SqliteStore(dbPath)` acquires the D003 exclusive single-active
   lock (bounded 2s busy timeout) BEFORE `SCHEMA_SQL`; a second active process
   fails closed with classified `SqliteSingleActiveError` (J1 asserts). Schema
   objects are `CREATE TABLE IF NOT EXISTS` (idempotent, forward-safe; no
   destructive migration exists in v0.3). D002 node-image registry: config
   seeds an UNINITIALIZED durable registry exactly once; every later start
   reconstructs from durable state — stale config can never roll back runtime
   activation (J1 asserts the active pin survives restart).
2. **Admin start**: `AdminStore` schema (IF NOT EXISTS) → `ensureBootstrapAdmin`
   BEFORE the Fastify app is returned/listened; fresh DB without an explicit
   non-empty secret throws (no listener, J3). Admin restart on an initialized
   DB needs no secret (J1/J3).
3. **Worker agent start** (`node-agent main.ts`): `loadAgentConfig` (env is the
   agent's ONE config path) → `HostNetworkProvisioner.ensureProvisioned()`
   BEFORE the loop registers (fatal, clear error on failure — the agent never
   accepts gate-dependent work unprovisioned) → mandatory
   `ProvisionedGateBoundary(ProductionGateBoundary(GateRuntime{executor,
   heartbeatPath, dnsProbe}))` → `AgentLoop.start()`. The gate boundary
   re-converges provisioning before EVERY prepare (drift detection) and the
   DNS probe (when configured) is the only agent-side gate input outside the
   compile input (it never changes policy_revision).
4. **Delivery order (gateway)**: assignment row (scheduler) → write-ahead
   `enforcement_bindings` row at delivery (`buildGateIntent`) → heartbeat
   delivery → agent prepare/admit → Running (binding → ready via CAS) →
   terminal (binding → stale/failed). Assignment rows are deleted when the
   job is observed terminal — J1 asserts uniqueness MID-RUN, not after.

Config-key → consumer → authority summary lives in
`INTEGRATION-CONFIG-PATH.md` (same directory).

## Critical Journeys (local, deterministic) — where each matrix item lives

- INT-U1/X2 provisioning convergence + double-apply:
  `packages/node-agent/test/host-provision.test.ts`
- INT-U2/X1 fail-closed refusal (boundary + runner level):
  `packages/node-agent/test/host-provision.test.ts`; journey level J1.
- INT-U3 startup/restart journeys: `packages/cli/test/critical-journeys.test.ts`
  (J1 happy path + restart cycle; J2 outage/restart with an ACTIVE assignment).
- INT-U4 configuration consistency: `packages/node-agent/test/config.test.ts`
  (AGENT_ENV_MAP uniqueness; probe parsing) + J1's three-way policy_revision
  equality + D002 seed-once/active-pin restart assertions.
- INT-X4 duplicate authority: J1 (second CP on a live store →
  `SqliteSingleActiveError`; same-id/different-payload node image → `EcfError`).
- INT-X5 admin bootstrap fail-closed: J3 (+ S001 assertions inside J1).
- NOT locally provable (recorded, routed to VAL001): real-kernel netns
  behavior, real sysctl/nft convergence on Linux, real Aliyun E3 tuple.

## INT-E3R disposition

**UNCHANGED — deferred to VAL001.** The frozen gate path did not move:

| file | blob SHA at base 0048712 | blob SHA at build HEAD |
|---|---|---|
| `packages/network/src/job-gate.ts` | `4dcf9f30f15bfe4478162e752a6bfba995683dfc` | identical |
| `packages/network/src/gate-runtime.ts` | `686930a0d03e26447a5c244d13e9dd7d72c8b7f9` | identical |
| `packages/network/src/gate-watchdog.ts` | `105e8c8f507ddcb9b0798228e35bd9b2d6daa897` | identical |
| `packages/network/src/policy.ts` | `d826d0be09cc5ac391e686ba37bacf4e4b1f9dc3` | identical |
| `packages/contracts/src/network.ts` | `6363c9cf319663c7c5293a53ee5b71801af18e66` | identical |

Justification: INT001 changed only (a) host-provisioning wiring OUTSIDE the
gate core (executor-seam consumer in node-agent), (b) agent-side env config,
(c) tests/fixtures/docs. No gate-path byte changed, so per TEST_MATRIX the
INT-E3R re-run is not REQUIRED; the E3-2 host provisioning and the DNS probe
composition are exactly the environment variables VAL001 must exercise on a
real R001-class host (the E3 runs already proved the provisioned host STATE is
required and sufficient for beyond-local delivery).

## Honest limits

- Windows build host: provisioning + gate journeys run against scripted fakes
  (the F1 GateRuntime honest pattern); no real Linux sysctl/nft was touched.
- J2's recovered job stays `Running` in the store if its terminal status was
  lost during the outage — the accepted upstream semantics (statuses are
  delivery-best-effort; sweeper/grace owns stuck Running jobs); the journey
  asserts exactly what D003/X3 require (single-active, recovery, no duplicate
  enforcement) and no more.
- The DNS probe composition is wiring only; on a deployment that does not set
  `ECF_GATE_DNS_PROBE_NAME`, gated jobs with resolvers configured refuse
  readiness fail-closed (the pre-existing N002 direction, unchanged).

## Gate results (full run at the final head — see evidence bundle)

Recorded in the evidence bundle
`verify/v0.3-int001/evidence/int001-20261001T114408Z-win/`
(identity.md, commands.tsv, raw logs, SHA256SUMS; evidence-only commit
`84bc6f0` on top of the product head `ec303cb`). Builder claim: install
(frozen lockfile), `pnpm typecheck` (all packages), focused suites
(node-agent + cli), and the full `pnpm test` are GREEN at the documented
head — exit 0 everywhere, focused 19 files / 176 tests, full 81 files /
1015 tests. Task-level PASS is not version Release PASS.
