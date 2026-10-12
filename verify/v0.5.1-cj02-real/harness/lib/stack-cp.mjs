// Q03 #310 harness — CP process entry (the assembled production stack).
//
// Adapted from the INT001 WSL precedent
// verify/v0.4-int001/harness/lib/stack-wsl.mjs with the v0.5.1 additions the
// frozen Task Pack requires: the T01 explicit deployment-effective tenant,
// the W01 principal assertion channel, and the RT002 build adapter pointing
// at the throwaway loopback registry:2 + docker-container buildx builder.
//
// Runs the REAL composition (cli buildSystem) as one standalone process.
// Secrets arrive via env; never logged, never committed. The identity line
// goes to stdout as the LAST line (JSON) — run-q03.sh consumes it.
//
// Q03_SEED_FOREIGN_TENANT=1 additionally seeds ONE historical foreign-tenant
// READY revision through the REAL SqliteStore API before buildSystem opens
// the file (the exact e2e-w01 mixed-tenant fixture discipline) — the subject
// of the not_visible negative, never used by any positive step.
import { mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.Q03_RUNX;
if (root == null || root === "") throw new Error("Q03_RUNX is required");
const runRoot = process.env.Q03_RUN_ROOT ?? "/root/q03-run";
const TENANT = process.env.Q03_TENANT ?? "tenant-q03-t01";
const FOREIGN = process.env.Q03_FOREIGN_TENANT ?? "tenant-q03-foreign-legacy";

const tmp = mkdtempSync(path.join(runRoot, "cp-"));
const SHARED_STORAGE = path.join(runRoot, "shared-storage");
const REGISTRY = process.env.Q03_REGISTRY ?? "http://127.0.0.1:5000";
const REGISTRY_HOST = REGISTRY.replace(/^https?:\/\//, "");

if (process.env.Q03_SEED_FOREIGN_TENANT === "1") {
  const { SqliteStore } = await import(pathToFileURL(path.join(root, "packages/control-plane/src/store/sqlite.ts")).href);
  const contracts = await import(pathToFileURL(path.join(root, "packages/contracts/src/index.ts")).href);
  const at = new Date().toISOString();
  const digest = "sha256:" + "b".repeat(64);
  const store = new SqliteStore(path.join(tmp, "cp.sqlite"));
  store.insertPrebuiltReady(contracts.RuntimeRevisionRecordSchema.parse({
    contract_version: contracts.RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: "rev-q03-foreign-legacy-only",
    tenant: FOREIGN,
    visibility: "tenant",
    source_kind: "prebuilt",
    source_id: null,
    build_id: null,
    prebuilt_index: `${REGISTRY_HOST}/q03/foreign@${digest}`,
    platform: "linux/amd64",
    repository: `${REGISTRY_HOST}/q03/foreign`,
    manifest_digest: digest,
    manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
    config_image_id: null,
    requirements: { kernel_min: null, libc: null },
    provenance_ref: null,
    evidence_ref: "verify/v0.5.1-cj02-real/seed-fixture.json",
    created_at: at,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: at },
    build_token: null,
    input_fingerprint: null,
    error: null,
  }));
  store.close();
  console.error(JSON.stringify({ role: "cp", seeded_foreign: { tenant: FOREIGN, revision_id: "rev-q03-foreign-legacy-only" } }));
}

const { CliConfigSchema } = await import(pathToFileURL(path.join(root, "packages/cli/src/config.ts")).href);
const { buildSystem } = await import(pathToFileURL(path.join(root, "packages/cli/src/compose.ts")).href);
const composition = await import(pathToFileURL(path.join(root, "packages/control-plane/src/composition.ts")).href);

const config = CliConfigSchema.parse({
  deployment: "q03-cj02-real",
  tenant: TENANT,
  homeRegion: "fake-east",
  agentSecret: process.env.Q03_AGENT_SECRET,
  adminToken: process.env.Q03_ADMIN_TOKEN ?? "q03-admin-token",
  dbPath: path.join(tmp, "cp.sqlite"),
  storage: { scheme: "fs", root: SHARED_STORAGE },
  providers: { fake: true },
  listen: { host: "127.0.0.1", port: 0 },
  gate: {
    resolverIps: ["10.220.53.1"],
    // The C01 default network is egress_class "registries", which the frozen
    // N001 compiler refuses without at least one scoped proxy endpoint. The
    // throwaway tuple designates the DNS fixture host as the (unprovisioned)
    // proxy endpoint: compilation admits, actual proxied egress stays dead
    // (nothing listens on 9999) — exactly the fail-closed direction Q03
    // exercises with the n-net-refused journey.
    proxyEndpoints: [{ ip: "10.220.53.1", port: 9999 }],
    enforcerId: "q03-enforcer",
    enforcerRevision: "n001-1",
  },
  principalChannel: { secret: process.env.Q03_ASSERTION_SECRET },
  build: {
    adapter: {
      capability: {
        backend_id: "buildx-docker-container",
        backend_version: "0.30.1",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: process.env.Q03_BUILDER ?? "runx-rt002-builder",
      registry: { endpoint: REGISTRY, namespace: "q03", credentials_ref: process.env.Q03_DOCKER_CONFIG ?? null },
      quotas: { max_context_bytes: 8 * 1024 * 1024, max_context_members: 512 },
      staging_root: path.join(tmp, "build-staging"),
      log_dir: path.join(tmp, "build-logs"),
      timeouts: { build_ms: 420000, verify_ms: 30000 },
    },
  },
  tuning: {
    intervals: { schedulerMs: 200, renewMs: 2000, observeMs: 1000, sweeperMs: 2000, poolMs: 60000, catalogMs: 600000 },
    heartbeatIntervalSeconds: 1,
    leaseTtlSeconds: 12,
    graceSeconds: 5,
  },
});
const system = buildSystem(config, { dev: true, env: {} });

// Q03 defect-isolation seed (harness-initiated, the INT001 p2 discipline):
// register the SAME base image the real build path publishes through the
// COMPOSED PRODUCTION registerPrebuilt with requirements { libc: "musl" }.
// The production service's own verifier re-observes the manifest against the
// live registry. This isolates the routed defect (build-created revisions are
// hardcoded requirements {libc:null}, which libc-gates the gateway runtime
// projection and starves assignment.runtime) WITHOUT any source change: the
// isolated journey proves the whole C02→K01→worker chain executes to a real
// terminal when the projection exists. Recorded as a non-claim: the pristine
// build-created-revision journey FAILS and stays FAIL.
if (process.env.Q03_SEED_PREBUILT === "1") {
  if (process.env.Q03_BASE_REPO == null || process.env.Q03_BASE_DIGEST == null) {
    throw new Error("Q03_SEED_PREBUILT=1 requires Q03_BASE_REPO/_DIGEST");
  }
  const REGHOST_SEED = REGISTRY.replace(/^https?:\/\//, "");
  const revision = await system.cp.environmentDomain.runtimeRevisions.registerPrebuilt({
    principal: { tenant: TENANT, isAdmin: true },
    revisionId: "runtime-q03-prebuilt-musl",
    repository: process.env.Q03_BASE_REPO.replace(/^[^/]+\//, `${REGHOST_SEED}/`),
    manifestDigest: process.env.Q03_BASE_DIGEST,
    manifestMediaType: process.env.Q03_BASE_MEDIA ?? "application/vnd.docker.distribution.manifest.v2+json",
    platform: "linux/amd64",
    prebuiltIndex: "q03-isolation-seed",
    requirements: { kernel_min: null, libc: "musl" },
  });
  console.error(JSON.stringify({
    role: "cp",
    seeded_prebuilt: {
      revision_id: revision.revision_id,
      state: revision.state,
      repository: process.env.Q03_BASE_REPO,
      manifest_digest: process.env.Q03_BASE_DIGEST,
      requirements: { libc: "musl" },
    },
  }));
}
await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
system.cp.start();
const addr = system.cp.api.server.address();
const disabled = [];
if (system.cp.environmentDomain != null) {
  for (const entry of composition.disabledCapabilityReasons(system.cp.environmentDomain.capabilityStatus)) {
    disabled.push(`${entry.capability}:${entry.reason}`);
  }
}
const capabilities = system.cp.environmentDomain != null
  ? Object.fromEntries(Object.entries(system.cp.environmentDomain.capabilityStatus).map(([k, v]) => [k, v.enabled ? "enabled" : `disabled:${v.reason}`]))
  : null;
writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ ...config, agentSecret: "<redacted>", principalChannel: { secret: "<redacted>" }, adminToken: "<redacted>" }, null, 2));
console.log(JSON.stringify({
  role: "cp",
  pid: process.pid,
  url: `http://127.0.0.1:${addr.port}`,
  tmp,
  tenant: TENANT,
  foreignTenant: FOREIGN,
  capabilities,
  disabledCapabilities: disabled,
}));
process.on("SIGTERM", () => {
  system.cp.stop();
  void system.cp.close().finally(() => process.exit(0));
});
