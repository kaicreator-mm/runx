// COMP2 oracle (b) CP entry: the REAL S5 composition (cli buildSystem) with
// the gate (resolverIps = the DNS fixture address) + the principal channel.
// The revision is registered through the COMPOSED PRODUCTION verifier
// (registerPrebuilt, anonymous RT002-K4 leg — COMP-G P3 precedent): G1 live.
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
const REPOSITORY = `${REGISTRY_HOST}/compg2/env-busybox`;
const DIGEST = process.env.CC2_REVISION_DIGEST;
const MEDIA = process.env.CC2_REVISION_MEDIA;

const config = CliConfigSchema.parse({
  deployment: "compg2-env",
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
        backend_id: "registry-standalone",
        backend_version: "2",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: "compg2-env-builder",
      registry: { endpoint: REGISTRY, namespace: "compg2", credentials_ref: null },
      quotas: { max_context_bytes: 1048576, max_context_members: 512 },
      staging_root: path.join(tmp, "build-staging"),
      log_dir: path.join(tmp, "build-logs"),
      timeouts: { build_ms: 60000, verify_ms: 30000 },
    },
  },
  tuning: { intervals: { schedulerMs: 200, renewMs: 2000, observeMs: 1000, sweeperMs: 60000, poolMs: 60000, catalogMs: 600000 }, heartbeatIntervalSeconds: 1 },
});
const system = buildSystem(config, { dev: true, env: {} });

// G1 (Composition-Completion #220): register the prebuilt revision through
// the composed production verifier. requirements MUST be present (libc set)
// so projectRuntimeRevisionDescription yields the gateway runtime projection.
const revision = await system.cp.environmentDomain.runtimeRevisions.registerPrebuilt({
  principal: { tenant: "default", isAdmin: true },
  revisionId: "runtime-compg2-env-busybox",
  repository: REPOSITORY,
  manifestDigest: DIGEST,
  manifestMediaType: MEDIA,
  platform: "linux/amd64",
  prebuiltIndex: "compg2",
  requirements: { kernel_min: null, libc: "musl" },
});
console.error(JSON.stringify({ role: "cp", registered: { revision_id: revision.revision_id, state: revision.state, evidence_ref: revision.evidence_ref } }));

await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
system.cp.start();
const addr = system.cp.api.server.address();
console.log(JSON.stringify({ role: "cp", pid: process.pid, url: `http://127.0.0.1:${addr.port}`, tmp, dbPath: config.dbPath }));
process.on("SIGTERM", () => {
  // Diagnostics for the run log: the ENV003 registry's in-memory evidence
  // (rejected results, dispatch refusals, incarnation revokes) and the live
  // agent records observed on the environment command channel.
  try {
    console.error("REGISTRY_EVIDENCE " + JSON.stringify(system.cp.environmentAgents?.listEvidence() ?? [], null, 2));
    console.error("LIVE_AGENTS " + JSON.stringify(system.cp.environmentAgents?.listLiveEnvironmentAgents() ?? [], null, 2));
  } catch { /* diagnostics only */ }
  system.cp.stop();
  void system.cp.close().finally(() => process.exit(0));
});
