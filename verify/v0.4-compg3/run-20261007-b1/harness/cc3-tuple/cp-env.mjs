// COMP3 oracle CP entry: the REAL S5 composition (cli buildSystem) with the
// gate (resolverIps = the DNS fixture address) + the principal channel —
// the compg2 cc2-tuple topology reused verbatim (namespaced compg3). The
// ownerProjection is composed inside createControlPlane (the seam under
// test); this entry changes nothing about it.
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { pathToFileURL } from "node:url";

const root = process.env.CC3_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { CliConfigSchema } = await import(f("packages/cli/src/config.ts"));
const { buildSystem } = await import(f("packages/cli/src/compose.ts"));

const tmp = mkdtempSync("/root/compg3/cp-");
const REGISTRY = process.env.CC3_REGISTRY || "http://127.0.0.1:5000";
const REGISTRY_HOST = REGISTRY.replace(/^https?:\/\//, "");
const REPOSITORY = `${REGISTRY_HOST}/compg3/env-busybox`;
const DIGEST = process.env.CC3_REVISION_DIGEST;
const MEDIA = process.env.CC3_REVISION_MEDIA;

const config = CliConfigSchema.parse({
  deployment: "compg3-env",
  homeRegion: "fake-east",
  agentSecret: process.env.CC3_AGENT_SECRET,
  adminToken: "compg3-admin-token",
  dbPath: path.join(tmp, "cp.sqlite"),
  storage: { scheme: "fs", root: path.join(tmp, "storage") },
  providers: { fake: true },
  listen: { host: "127.0.0.1", port: 0 },
  gate: { resolverIps: ["10.220.53.1"], enforcerId: "compg3-enforcer", enforcerRevision: "n001-1" },
  principalChannel: { secret: process.env.CC3_ASSERTION_SECRET },
  build: {
    adapter: {
      capability: {
        backend_id: "registry-standalone",
        backend_version: "2",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: "compg3-env-builder",
      registry: { endpoint: REGISTRY, namespace: "compg3", credentials_ref: null },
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
// the composed production verifier (requirements present so the gateway
// runtime projection yields).
const revision = await system.cp.environmentDomain.runtimeRevisions.registerPrebuilt({
  principal: { tenant: "default", isAdmin: true },
  revisionId: "runtime-compg3-env-busybox",
  repository: REPOSITORY,
  manifestDigest: DIGEST,
  manifestMediaType: MEDIA,
  platform: "linux/amd64",
  prebuiltIndex: "compg3",
  requirements: { kernel_min: null, libc: "musl" },
});
console.error(JSON.stringify({ role: "cp", registered: { revision_id: revision.revision_id, state: revision.state, evidence_ref: revision.evidence_ref } }));

// COMP3 seam observatory: the composed domain MUST carry the live-owner
// projection (the exact defect-#3 fix surface), derived from the durable
// ENV002 owner store row.
const projection = system.cp.environmentDomain?.ownerProjection;
console.error(JSON.stringify({
  role: "cp",
  ownerProjectionComposed: typeof projection === "function",
  sample: projection == null ? null : projection({ env_id: "env-unknown", owner_id: "own-unknown" }),
}));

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
