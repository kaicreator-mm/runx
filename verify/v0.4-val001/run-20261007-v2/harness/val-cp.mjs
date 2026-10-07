// VAL001 (v0.4-VAL001-V1) independent-validation CP entry — the REAL S5
// composition (cli buildSystem) on the WSL tuple, topology per the
// lifecycle/int001 precedents: PRODUCTION build group (RT002 buildx adapter
// over throwaway registry:2 + docker-container builder), N001 gate
// (resolverIps = the DNS fixture /32 on lo), the principal assertion channel,
// ONE deployment-designated shared fs object-storage root + the CHK002
// checkpoint root, fake/fixed-pool provider.
//
// Modes (VAL_CP_MODE):
//   plain    — nothing seeded (the only READY revision must come from a REAL
//              build) — rows 2/7 (cold replacement pull, replacement leg).
//   prebuilt — ALSO registers the prebuilt busybox revision through the
//              composed PRODUCTION service `registerPrebuilt` with
//              `requirements { libc: "musl" }` (the INT001 BINDING retry
//              fix 1 fixture) — row 3 gated-lane repeat.
//
// Independent validator harness (K3: no product-source writes; this file
// lives under verify/v0.4-val001/).
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { pathToFileURL } from "node:url";

const root = process.env.VAL_ROOT;
if (root == null || root === "") throw new Error("VAL_ROOT is required");
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { CliConfigSchema } = await import(f("packages/cli/src/config.ts"));
const { buildSystem } = await import(f("packages/cli/src/compose.ts"));
const composition = await import(f("packages/control-plane/src/composition.ts"));

const mode = process.env.VAL_CP_MODE ?? "plain";
const runRoot = process.env.VAL_RUN_ROOT ?? "/root/val001-run";
const tmp = mkdtempSync(path.join(runRoot, "cp-"));
// ONE deployment-designated object-storage root shared by CP and agents
// (the int001/compg/lifecycle tuple story).
const SHARED_STORAGE = path.join(runRoot, "shared-storage");
const REGISTRY = process.env.VAL_REGISTRY ?? "http://127.0.0.1:5000";
const REGISTRY_HOST = REGISTRY.replace(/^https?:\/\//, "");
const NAMESPACE = process.env.VAL_NAMESPACE ?? "val001";
const REVISION_DIGEST = process.env.VAL_REVISION_DIGEST ?? "";
const REVISION_MEDIA = process.env.VAL_REVISION_MEDIA ?? "";

const config = CliConfigSchema.parse({
  deployment: "val001-env",
  homeRegion: "fake-east",
  agentSecret: process.env.VAL_AGENT_SECRET,
  adminToken: "val001-admin-token",
  dbPath: process.env.VAL_DB_PATH ?? path.join(tmp, "cp.sqlite"),
  storage: { scheme: "fs", root: SHARED_STORAGE },
  providers: { fake: true },
  listen: { host: "127.0.0.1", port: Number(process.env.VAL_CP_PORT ?? 0) },
  gate: { resolverIps: ["10.220.53.1"], enforcerId: "val001-enforcer", enforcerRevision: "n001-1" },
  principalChannel: { secret: process.env.VAL_ASSERTION_SECRET },
  build: {
    adapter: {
      capability: {
        backend_id: "buildx-docker-container",
        backend_version: "0.30.1",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: process.env.VAL_BUILDER ?? "val001-builder",
      registry: { endpoint: REGISTRY, namespace: NAMESPACE, credentials_ref: process.env.VAL_DOCKER_CONFIG ?? null },
      quotas: { max_context_bytes: 1048576, max_context_members: 512 },
      staging_root: path.join(tmp, "build-staging"),
      log_dir: path.join(tmp, "build-logs"),
      timeouts: { build_ms: 420000, verify_ms: 30000 },
    },
  },
  tuning: { intervals: { schedulerMs: 200, renewMs: 2000, observeMs: 1000, sweeperMs: 60000, poolMs: 60000, catalogMs: 600000 }, heartbeatIntervalSeconds: 1 },
});
const system = buildSystem(config, { dev: true, env: {} });

let seeded = null;
if (mode === "prebuilt") {
  if (REVISION_DIGEST === "" || REVISION_MEDIA === "") throw new Error("prebuilt mode requires VAL_REVISION_DIGEST/_MEDIA");
  try {
    const revision = await system.cp.environmentDomain.runtimeRevisions.registerPrebuilt({
      principal: { tenant: "default", isAdmin: true },
      revisionId: `runtime-val001-${NAMESPACE}`,
      repository: `${REGISTRY_HOST}/${NAMESPACE}/base`,
      manifestDigest: REVISION_DIGEST,
      manifestMediaType: REVISION_MEDIA,
      platform: "linux/amd64",
      prebuiltIndex: `val001-${mode}`,
      requirements: { kernel_min: null, libc: "musl" },
    });
    seeded = {
      revision_id: revision.revision_id,
      state: revision.state,
      repository: `${REGISTRY_HOST}/${NAMESPACE}/base`,
      manifest_digest: REVISION_DIGEST,
    };
    console.error(JSON.stringify({ role: "cp", registered: seeded }));
  } catch (error) {
    // A CP RESTART on the same database re-enters here with the revision row
    // already present (UNIQUE constraint) — that is the expected crash-restart
    // shape, not a failure; the durable row is the truth.
    console.error(JSON.stringify({ role: "cp", already_registered: `runtime-val001-${NAMESPACE}`, reason: String(error).slice(0, 140) }));
  }
}

await system.cp.api.listen({ host: "127.0.0.1", port: Number(process.env.VAL_CP_PORT ?? 0) });
system.cp.start();
const addr = system.cp.api.server.address();
const capabilities = system.cp.environmentDomain != null
  ? Object.fromEntries(Object.entries(system.cp.environmentDomain.capabilityStatus).map(([k, v]) => [k, v.enabled ? "enabled" : `disabled:${v.reason}`]))
  : null;
const disabled = [];
if (system.cp.environmentDomain != null) {
  for (const entry of composition.disabledCapabilityReasons(system.cp.environmentDomain.capabilityStatus)) {
    disabled.push(`${entry.capability}:${entry.reason}`);
  }
}
console.log(JSON.stringify({ role: "cp", pid: process.pid, url: `http://127.0.0.1:${addr.port}`, tmp, dbPath: config.dbPath, registryHost: REGISTRY_HOST, seeded, capabilities, disabled }));
process.on("SIGTERM", () => {
  try { system.cp.stop(); } catch { /* already stopping */ }
  void system.cp.close().finally(() => process.exit(0));
});
