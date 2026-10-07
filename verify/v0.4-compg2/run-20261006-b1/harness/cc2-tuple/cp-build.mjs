// COMP2 oracle (a) CP entry: the REAL S5 composition (cli buildSystem) with
// LIVE build admission (backend + storage + registry credential — the real
// RT002 buildx adapter is handed to RT003) against the throwaway registry:2.
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { pathToFileURL } from "node:url";

const root = process.env.CC2_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { CliConfigSchema } = await import(f("packages/cli/src/config.ts"));
const { buildSystem } = await import(f("packages/cli/src/compose.ts"));

const tmp = mkdtempSync("/root/compg2/cp-");
const REGISTRY = process.env.CC2_REGISTRY || "http://127.0.0.1:5000";
const REGISTRY_HOST = REGISTRY.replace(/^https?:\/\//, "");

const config = CliConfigSchema.parse({
  deployment: "compg2-build",
  homeRegion: "fake-east",
  agentSecret: process.env.CC2_AGENT_SECRET,
  adminToken: "compg2-admin-token",
  dbPath: path.join(tmp, "cp.sqlite"),
  storage: { scheme: "fs", root: path.join(tmp, "storage") },
  providers: { fake: true },
  listen: { host: "127.0.0.1", port: 0 },
  gate: { resolverIps: ["10.220.53.1"], enforcerId: "compg2-enforcer", enforcerRevision: "n001-1" },
  principalChannel: { secret: process.env.CC2_ASSERTION_SECRET },
  build: {
    adapter: {
      capability: {
        backend_id: "buildx-docker-container",
        backend_version: "0.30.1",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: process.env.CC2_BUILDER || "compg2-builder",
      registry: {
        endpoint: REGISTRY,
        namespace: "compg2",
        // Non-null credential reference => the real adapter is composed (G1
        // matrix). The local registry:2 is anonymous; the Basic entry
        // satisfies the RT002-K4 by-reference resolution.
        credentials_ref: process.env.CC2_DOCKER_CONFIG,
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
await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
system.cp.start();
const addr = system.cp.api.server.address();
console.log(JSON.stringify({ role: "cp", pid: process.pid, url: `http://127.0.0.1:${addr.port}`, tmp, dbPath: config.dbPath, registryHost: REGISTRY_HOST }));
process.on("SIGTERM", () => {
  system.cp.stop();
  void system.cp.close().finally(() => process.exit(0));
});
