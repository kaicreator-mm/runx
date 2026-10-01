# INT001 — The ONE authoritative configuration path (v0.3 converged)

Per concern: the config key, the consumer that reads it, and the component
that OWNS the authority. Any second reader/writer of the same concern is a
duplicate-authority defect and must be routed back to the owner task.

| concern | config key / source | consumer (reads it) | authority (owns semantics) |
|---|---|---|---|
| Control plane | `ecf.config.json` (`CliConfigSchema`) / env, composed in `packages/cli/src/compose.ts` (`buildSystem`) | `createControlPlane` (`ControlPlaneConfigSchema`) | `@ecf/control-plane` (`src/config.ts`) |
| Deployment single-active (D003) | `dbPath` (CP config) | `SqliteStore` constructor (`acquireSingleActiveLock`) | `@ecf/control-plane/src/store/sqlite.ts` |
| Node image pin (D002/I001) | CP config `nodeImages` + `activeNodeImageRevision` | `NodeImageRegistry` via the durable persistence hook | durable SQLite registry (`store/sqlite.ts`); config seeds ONCE |
| Gate intent template (N002) | CP config `gate` (`GateConfigSchema`: resolverIps, proxyEndpoints, internalCidrs, metadataEndpoints, enforcerId, enforcerRevision, heartbeatTimeoutMs) | `AgentGateway.buildGateIntent` (sole producer of `assignment.gate` + write-ahead `enforcement_bindings` row) | `@ecf/control-plane` — the ONLY topology/enforcer authority |
| Worker agent identity/runtime | env `ECF_CONTROL_PLANE_URL`, `ECF_AGENT_TOKEN`, `ECF_RUNTIME_BACKEND`, `ECF_WORK_DIR`, … (full map: `AGENT_ENV_MAP`) | `loadAgentConfig` (`AgentConfigSchema`) | `@ecf/node-agent/src/config.ts` — the agent env is the agent's ONLY config path (no config files on workers) |
| Host network provisioning (E3-2, INT001) | NO user key (fixed converged state; constants in `host-provision.ts`) | `HostNetworkProvisioner` at `main.ts` startup + `ProvisionedGateBoundary` before every gate prepare | `@ecf/node-agent/src/host-provision.ts`. Deliberately keyless: there is no legitimate configuration of a gated worker whose host lacks `ip_forward=1` + the 10.221/16 MASQUERADE, so no flag can turn it off (fail-closed, no bypass). |
| Gate DNS readiness probe (INT001 composition of N002) | env `ECF_GATE_DNS_PROBE_NAME`, `ECF_GATE_DNS_PROBE_EXPECT_A` | `dnsProbeFromConfig` → `GateRuntime({ dnsProbe })` in `main.ts` | deployment chooses the probe target (a name the approved resolvers actually answer); agent env is the single delivery path. Absent ⇒ gate topologies with resolvers refuse readiness (fail-closed, unchanged N002 direction). The probe is NOT a compile input — policy_revision is unaffected. |
| Admin server (S001) | env `ECF_ADMIN_HOST`, `ECF_ADMIN_PORT`, `ECF_ADMIN_DB`, `ECF_CP_URL`, `ECF_ADMIN_TOKEN` (fallback `ECF_CP_ADMIN_TOKEN`), `ECF_REPORTS_DIR`, `ECF_ADMIN_BOOTSTRAP_PASSWORD` | `AdminServerConfigSchema` + `createAdminServer`/`main()` in `packages/admin/src/server.ts` | `@ecf/admin`; bootstrap secret required on a fresh DB, never rendered/stored in plaintext |
| Admin users/sessions | admin SQLite (`users`/`sessions`/`api_tokens`) | `AdminStore` | `@ecf/admin/src/users.ts` (scrypt, server-side sessions) |
| Woodpecker bootstrap env (W001/#97) | `BootstrapSpec` env keys (`ECF_*` reserved set) | `renderWoodpeckerPoolCommand` (CP launcher) / woodpecker agent bootstrap | `@ecf/woodpecker/src/bootstrap.ts` owns the reserved-key vocabulary; the CP only renders it |
| Autoscaler (W001) | admin UI Woodpecker settings → `AutoScalerConfig` | `AutoScaler` loop (composed in `packages/cli/src/ci-scaler.ts`) | `@ecf/woodpecker/src/scaler.ts` |
| Storage backend | CP config `storage` (`StorageTopologySchema`) | gateway credential factory + worker `StorageBackend` | `@ecf/contracts` schema; composition in `@ecf/cli` |

## Startup ordering (fail-closed by construction)

```
CP:    D003 lock → schema → D002 durable registry (seed once) → services → HTTP
Admin: store schema → ensureBootstrapAdmin (throws on fresh DB w/o secret) → listen
Agent: env config → host provisioning (E3-2, fatal on failure) →
       mandatory gate boundary (provisioning re-check per prepare) → loop.start()
```

Cross-cutting rules enforced by the journeys (`packages/cli/test/critical-journeys.test.ts`):
a second ACTIVE CP on the same `dbPath` is refused (not last-writer-wins);
admin bootstrap never binds without a secret on a fresh DB; a gated agent
never accepts work on an unprovisioned host; the CP-persisted policy_revision
is byte-identical to the agent-side compile from the delivered intent.
