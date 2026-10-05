/**
 * API002-P4 control-plane process entry (harness, public-safe).
 *
 * Runs the REAL control-plane application gateway as a standalone HTTP
 * listener on 127.0.0.1 (the production composition that WIR001 will wire
 * into createControlPlane). The shared assertion secret arrives via the
 * ECF_APPLICATION_ASSERTION_SECRET environment variable; when unset the
 * gateway is constructed with verifier=undefined and every application route
 * fails closed (typed unavailable) — the P4 fail-closed phase.
 *
 * Secrets: never logged, never echoed. P4_PKG_DIR must point at
 * packages/control-plane so the workspace imports resolve.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const base = process.env.P4_PKG_DIR;
if (base == null || base === "") throw new Error("P4_PKG_DIR is required");
const requireFromPkg = createRequire(pathToFileURL(join(base, "package.json")).href);
const fastify = requireFromPkg("fastify");
const contracts = await import(pathToFileURL(join(base, "../contracts/src/index.ts")).href);
const { createApplicationGateway, createHmacApplicationAssertionVerifier, registerApplicationRoutes } =
  await import(pathToFileURL(join(base, "src/application-gateway.ts")).href);
const { EnvironmentService } = await import(pathToFileURL(join(base, "src/environments.ts")).href);
const { RuntimeRevisionService } = await import(pathToFileURL(join(base, "src/runtime-revisions.ts")).href);
const { SqliteStore } = await import(pathToFileURL(join(base, "src/store/sqlite.ts")).href);

const DIGEST = contracts.ManifestDigestSchema.parse(`sha256:${"a".repeat(64)}`);
const MEDIA = contracts.ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY = {
  backend_id: "buildkit-p4",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
};

class FakeAllocator {
  constructor(store) {
    this.store = store;
  }
  async acquireEnvironment(input) {
    const allocationId = `pool-${input.consumer.owner_id}`;
    const now = new Date().toISOString();
    this.store.claimAllocationIntent({
      allocation_id: allocationId,
      consumer_kind: "environment",
      consumer_id: input.consumer.env_id,
      generation: input.consumer.generation,
      owner_id: input.consumer.owner_id,
      acquire_effect_key: input.effectKey,
      input_hash: `sha256:${"4".repeat(64)}`,
      resource_kind: "fixed_pool",
      node_id: "node-p4-1",
      cpu: input.requirement.cpu,
      memory_gib: input.requirement.memory_gib,
      lease_id: null,
      lease_epoch: null,
      state: "live",
      release_effect_key: null,
      release_outcome: null,
      last_error: null,
      created_at: now,
      updated_at: now,
    });
    const record = this.store.getAllocation(allocationId);
    if (record == null) throw new Error("fixture allocation missing");
    return { status: "allocated", allocation: record };
  }
  async releaseEnvironment(input) {
    const updated = this.store.updateAllocation(
      input.allocationId,
      { state: "released", release_effect_key: input.effectKey, release_outcome: "RELEASED" },
      new Date().toISOString(),
    );
    if (updated == null) throw new Error("fixture allocation missing for release");
    return { status: "RELEASED", allocation: updated };
  }
}

const fakeVerifier = {
  verify() {
    return {
      verified: true,
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: "linux/amd64",
      evidence_ref: "evidence/p4-verify.json",
    };
  },
};

class FakeBuildBackend {
  async execute() {
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: "linux/amd64",
      input_fingerprint: `sha256:${"5".repeat(64)}`,
      provenance_ref: "evidence/p4-provenance.json",
      log_ref: "evidence/p4-build.log",
    };
  }
}

const secret = process.env.ECF_APPLICATION_ASSERTION_SECRET;
const store = new SqliteStore(":memory:");
const revisions = new RuntimeRevisionService({ store, backend: new FakeBuildBackend(), capability: CAPABILITY, verifier: fakeVerifier });
const allocator = new FakeAllocator(store);
const environments = new EnvironmentService({ store, revisions, allocations: allocator });

// Prebuilt READY revision for the P4 tenant (a deployment registers its
// runtime revisions out of band; RT003 owns this authority).
store.insertPrebuiltReady(contracts.RuntimeRevisionRecordSchema.parse({
  contract_version: contracts.RUNTIME_REVISION_CONTRACT_VERSION,
  revision_id: "rev-p4-ready",
  tenant: "p4-tenant",
  source_kind: "prebuilt",
  prebuilt_index: "index-p4",
  platform: "linux/amd64",
  repository: "registry.example.test/runx/runtime",
  manifest_digest: DIGEST,
  manifest_media_type: MEDIA,
  state: "READY",
  publication: { complete: true, platform_verified: true, verified_at: new Date().toISOString() },
  created_at: new Date().toISOString(),
}));

const gateway = createApplicationGateway({
  verifier: secret == null ? undefined : createHmacApplicationAssertionVerifier({ secret }),
  store,
  environments,
  revisions,
});
const app = fastify({ logger: false });
registerApplicationRoutes(app, gateway);
const port = Number(process.env.P4_CP_PORT ?? 0);
app
  .listen({ host: "127.0.0.1", port })
  .then((address) => {
    // Topology identity only — never the secret value.
    console.log(JSON.stringify({ role: "cp", pid: process.pid, address, verifierConfigured: secret != null }));
  })
  .catch((error) => {
    console.error(String(error));
    process.exit(1);
  });
