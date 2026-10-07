// #227 (v0.4-ENV003-RVK1) oracle CP entry: the REAL S5 composition (cli
// buildSystem) with LIVE build admission (the compg2/lifecycle build
// topology: registry credential reference -> the real RT002 buildx adapter
// for the DOCKERFILE revision) + the gate + the principal channel. The #225
// prepare/execute dispatch callers ride createControlPlane unchanged; this
// entry is the lifecycle life-cp.mjs with rvk naming only.
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { pathToFileURL } from "node:url";

const root = process.env.RVK_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { CliConfigSchema } = await import(f("packages/cli/src/config.ts"));
const { buildSystem } = await import(f("packages/cli/src/compose.ts"));

const tmp = mkdtempSync("/root/rvk/cp-");
const REGISTRY = process.env.RVK_REGISTRY || "http://127.0.0.1:5000";

const config = CliConfigSchema.parse({
  deployment: "rvk-env",
  homeRegion: "fake-east",
  agentSecret: process.env.RVK_AGENT_SECRET,
  adminToken: "rvk-admin-token",
  dbPath: path.join(tmp, "cp.sqlite"),
  // One deployment-designated object-storage root shared with the node agent
  // (the lifecycle stack design): CP build contexts + the node storage reads.
  storage: { scheme: "fs", root: process.env.RVK_SHARED_STORAGE },
  providers: { fake: true },
  listen: { host: "127.0.0.1", port: 0 },
  gate: { resolverIps: ["10.220.53.1"], enforcerId: "rvk-enforcer", enforcerRevision: "n001-1" },
  principalChannel: { secret: process.env.RVK_ASSERTION_SECRET },
  build: {
    adapter: {
      capability: {
        backend_id: "buildx-docker-container",
        backend_version: "0.30.1",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: process.env.RVK_BUILDER || "rvk-builder",
      registry: {
        endpoint: REGISTRY,
        namespace: "rvk",
        credentials_ref: process.env.RVK_DOCKER_CONFIG,
      },
      quotas: { max_context_bytes: 1048576, max_context_members: 512 },
      staging_root: path.join(tmp, "build-staging"),
      log_dir: path.join(tmp, "build-logs"),
      timeouts: { build_ms: 420000, verify_ms: 30000 },
    },
  },
  tuning: { intervals: { schedulerMs: 200, renewMs: 2000, observeMs: 1000, sweeperMs: 60000, poolMs: 60000, catalogMs: 600000 }, heartbeatIntervalSeconds: 1 },
});
const system = buildSystem(config, { dev: true, env: {} });
console.error(JSON.stringify({ role: "cp", composition: "createControlPlane->composeEnvironmentDomainServices" }));

await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
system.cp.start();
const addr = system.cp.api.server.address();
console.log(JSON.stringify({ role: "cp", pid: process.pid, url: `http://127.0.0.1:${addr.port}`, tmp, dbPath: config.dbPath }));
process.on("SIGTERM", () => {
  try {
    console.error("REGISTRY_EVIDENCE " + JSON.stringify(system.cp.environmentAgents?.listEvidence() ?? [], null, 2));
    console.error("LIVE_AGENTS " + JSON.stringify(system.cp.environmentAgents?.listLiveEnvironmentAgents() ?? [], null, 2));
  } catch { /* diagnostics only */ }
  system.cp.stop();
  void system.cp.close().finally(() => process.exit(0));
});
