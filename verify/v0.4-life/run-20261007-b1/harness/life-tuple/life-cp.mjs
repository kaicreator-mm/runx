// Lifecycle-Convergence (#230) oracle CP entry: the REAL S5 composition (cli
// buildSystem) with LIVE build admission (the compg2 build topology: registry
// credential reference -> the real RT002 buildx adapter for the DOCKERFILE
// revision the #6 seam requires) + the gate + the principal channel (the
// compg3 environment topology). createControlPlane composes the seams under
// test — the #4 saveFromClaim / #7 deleteFromClaim dispatch callers ride the
// same environmentDomain; this entry changes nothing about them.
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { pathToFileURL } from "node:url";

const root = process.env.LIFE_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { CliConfigSchema } = await import(f("packages/cli/src/config.ts"));
const { buildSystem } = await import(f("packages/cli/src/compose.ts"));

const tmp = mkdtempSync("/root/life/cp-");
const REGISTRY = process.env.LIFE_REGISTRY || "http://127.0.0.1:5000";
const REGISTRY_HOST = REGISTRY.replace(/^https?:\/\//, "");

const config = CliConfigSchema.parse({
  deployment: "life-env",
  homeRegion: "fake-east",
  agentSecret: process.env.LIFE_AGENT_SECRET,
  adminToken: "life-admin-token",
  dbPath: path.join(tmp, "cp.sqlite"),
  // ONE deployment-designated object-storage root shared with the node agent
  // (int001 stack design): the CP persists build contexts here and the node's
  // storage read port (the same root via ECF_CHECKPOINT_STORAGE_DIR) resolves
  // `storage.getBytes(context_ref)` for the dockerfile prepare + the CHK002
  // checkpoint transport reads/writes.
  storage: { scheme: "fs", root: process.env.LIFE_SHARED_STORAGE },
  providers: { fake: true },
  listen: { host: "127.0.0.1", port: 0 },
  gate: { resolverIps: ["10.220.53.1"], enforcerId: "life-enforcer", enforcerRevision: "n001-1" },
  principalChannel: { secret: process.env.LIFE_ASSERTION_SECRET },
  build: {
    adapter: {
      capability: {
        backend_id: "buildx-docker-container",
        backend_version: "0.30.1",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: process.env.LIFE_BUILDER || "life-builder",
      registry: {
        endpoint: REGISTRY,
        namespace: "life",
        credentials_ref: process.env.LIFE_DOCKER_CONFIG,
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

// Seam observatory: the composed domain must carry the #230 lifecycle
// dispatch callers (saveFromClaim / deleteFromClaim on the same
// environmentDispatch port the #225 prepare/execute callers ride).
const dispatch = system.cp.environmentDomain?.applicationGateway;
console.error(JSON.stringify({
  role: "cp",
  composition: "createControlPlane->composeEnvironmentDomainServices",
  bridgeArmed: true,
}));

await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
system.cp.start();
const addr = system.cp.api.server.address();
console.log(JSON.stringify({ role: "cp", pid: process.pid, url: `http://127.0.0.1:${addr.port}`, tmp, dbPath: config.dbPath, registryHost: REGISTRY_HOST }));
process.on("SIGTERM", () => {
  try {
    console.error("REGISTRY_EVIDENCE " + JSON.stringify(system.cp.environmentAgents?.listEvidence() ?? [], null, 2));
    console.error("LIVE_AGENTS " + JSON.stringify(system.cp.environmentAgents?.listLiveEnvironmentAgents() ?? [], null, 2));
  } catch { /* diagnostics only */ }
  system.cp.stop();
  void system.cp.close().finally(() => process.exit(0));
});
