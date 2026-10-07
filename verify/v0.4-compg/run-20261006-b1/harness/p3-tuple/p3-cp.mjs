// COMPG P3 re-run — CP entry (WSL tuple harness): the REAL S5 composition
// (cli buildSystem) with the build/registry group (G1: the production
// manifest verifier), the gate (resolverIps = the DNS fixture address) and
// the principal channel. The revision is registered through the COMPOSED
// PRODUCTION service `registerPrebuilt` (G1 live) — NO out-of-band seeding.
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { pathToFileURL } from "node:url";

const root = process.env.P3_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { CliConfigSchema } = await import(f("packages/cli/src/config.ts"));
const { buildSystem } = await import(f("packages/cli/src/compose.ts"));
const contracts = await import(f("packages/contracts/src/index.ts"));

const tmp = mkdtempSync("/root/compg-p3/cp-");
const REGISTRY = process.env.P3_REGISTRY || "http://127.0.0.1:5000";
const REGISTRY_HOST = REGISTRY.replace(/^https?:\/\//, "");
const REPOSITORY = `${REGISTRY_HOST}/compg/p3-busybox`;
const DIGEST = process.env.P3_REVISION_DIGEST; // sha256 of the pushed manifest
const MEDIA = process.env.P3_REVISION_MEDIA; // media type the registry serves

const config = CliConfigSchema.parse({
  deployment: "compg-p3",
  homeRegion: "fake-east",
  agentSecret: process.env.P3_AGENT_SECRET,
  adminToken: "p3-admin-token",
  dbPath: path.join(tmp, "cp.sqlite"),
  storage: { scheme: "fs", root: path.join(tmp, "storage") },
  providers: { fake: true },
  listen: { host: "127.0.0.1", port: 0 },
  gate: { resolverIps: ["10.220.53.1"], enforcerId: "p3-enforcer", enforcerRevision: "n001-1" },
  principalChannel: { secret: process.env.P3_ASSERTION_SECRET },
  build: {
    adapter: {
      capability: {
        backend_id: "registry-standalone",
        backend_version: "2",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: "compg-p3-builder",
      registry: { endpoint: REGISTRY, namespace: "compg", credentials_ref: null },
      quotas: { max_context_bytes: 1048576, max_context_members: 512 },
      staging_root: path.join(tmp, "build-staging"),
      log_dir: path.join(tmp, "build-logs"),
      timeouts: { build_ms: 60000, verify_ms: 10000 },
    },
  },
  tuning: { intervals: { schedulerMs: 200, renewMs: 2000, observeMs: 1000, sweeperMs: 60000, poolMs: 60000, catalogMs: 600000 }, heartbeatIntervalSeconds: 1 },
});
const system = buildSystem(config, { dev: true, env: {} });

// G1 (Composition-Completion #220): register the prebuilt revision through
// the composed production service — the verifier is the PRODUCTION registry
// verifier (RT002 owner machinery over the configured endpoint). Anonymous
// registry access (credentials_ref null) is the RT002-K4 anonymous leg.
// The retry guidance fixture rule: requirements MUST be present (libc set) so
// projectRuntimeRevisionDescription yields the gateway runtime projection.
const revision = await system.cp.environmentDomain.runtimeRevisions.registerPrebuilt({
  principal: { tenant: "default", isAdmin: true },
  revisionId: "runtime-compg-p3-busybox",
  repository: REPOSITORY,
  manifestDigest: DIGEST,
  manifestMediaType: MEDIA,
  platform: "linux/amd64",
  prebuiltIndex: "compg-p3",
  requirements: { kernel_min: null, libc: "musl" },
});
console.error(JSON.stringify({ role: "cp", registered: { revision_id: revision.revision_id, state: revision.state, evidence_ref: revision.evidence_ref } }));

await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
system.cp.start();
const addr = system.cp.api.server.address();
console.log(JSON.stringify({ role: "cp", pid: process.pid, url: `http://127.0.0.1:${addr.port}`, tmp, digest: DIGEST, repository: REPOSITORY }));
process.on("SIGTERM", () => {
  system.cp.stop();
  void system.cp.close().finally(() => process.exit(0));
});
