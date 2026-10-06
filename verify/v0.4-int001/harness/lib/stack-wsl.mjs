// INT001 harness — WSL CP process entry (the assembled production stack).
//
// Runs the REAL S5 composition (cli buildSystem) as a standalone process on
// the WSL tuple with the PRODUCTION build group (RT002 buildx adapter over a
// throwaway registry:2 + a docker-container buildx builder), the N001 gate
// (resolverIps = the DNS fixture address), the principal assertion channel,
// durable fs storage and the fake/fixed-pool providers — per the compg P3
// precedent (verify/v0.4-compg/run-20261006-b1/harness) which is the bound
// pack's named reuse input.
//
// Modes (INT001_STACK_MODE):
//   cj   — the Critical Journey stack: NOTHING seeded; the only READY
//          revision must come from the REAL UI build (steps 1-3).
//   p2   — the §7-reuse stack: registers the prebuilt busybox revision
//          through the COMPOSED PRODUCTION service `registerPrebuilt`
//          (G1 live: the verifier verifies against the real registry:2) with
//          `requirements { libc: "musl" }` — BINDING retry fix 1
//          (#110 comment 6006895116). Recorded non-claim: registerPrebuilt is
//          harness-initiated (the CJ build step itself stays real-build-only).
//
// Secrets arrive via env; never logged, never echoed. The identity line goes
// to stdout as the LAST line (JSON) — the run scripts consume it.
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { pathToFileURL } from "node:url";

const root = process.env.INT001_ROOT;
if (root == null || root === "") throw new Error("INT001_ROOT is required");
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { CliConfigSchema } = await import(f("packages/cli/src/config.ts"));
const { buildSystem } = await import(f("packages/cli/src/compose.ts"));
const composition = await import(f("packages/control-plane/src/composition.ts"));

const mode = process.env.INT001_STACK_MODE ?? "cj";
const runRoot = process.env.INT001_RUN_ROOT ?? "/root/int001-run";
const tmp = mkdtempSync(path.join(runRoot, "cp-"));
// R2 class (a) harness fix: the deployment designates ONE object-storage root
// shared by the CP and the node agents (the compg P3 tuple story): the CP
// writes build contexts + reads execution logs there, the agent's
// dockerfile-revision prepare reads the context object + writes the execution
// log objects there. A per-boot tmp root here broke the agent's
// `storage.getBytes(context_ref)` (the RT003 workspace source) — the prepare
// went AMBIGUOUS ("RT003 workspace source object is unavailable") and the
// environment stranded at CREATING with the op ADMITTED.
// NOTE: run-wsl.sh sets INT001_RUN_ROOT to the MODE subdirectory
// (/root/int001-run/<mode>) — the SAME directory the agents' ECF_STORAGE_DIR
// points into, so this single join is the shared root both processes use.
const SHARED_STORAGE = path.join(runRoot, "shared-storage");
const REGISTRY = process.env.INT001_REGISTRY ?? "http://127.0.0.1:5000";
const REGISTRY_HOST = REGISTRY.replace(/^https?:\/\//, "");
const NAMESPACE = process.env.INT001_NAMESPACE ?? "int001";
const LISTEN_HOST = process.env.INT001_CP_HOST ?? "127.0.0.1";
const REVISION_DIGEST = process.env.INT001_REVISION_DIGEST ?? "";
const REVISION_MEDIA = process.env.INT001_REVISION_MEDIA ?? "";

const config = CliConfigSchema.parse({
  deployment: `int001-${mode}`,
  homeRegion: "fake-east",
  agentSecret: process.env.INT001_AGENT_SECRET,
  adminToken: process.env.INT001_ADMIN_TOKEN ?? "int001-admin-token",
  dbPath: path.join(tmp, "cp.sqlite"),
  storage: { scheme: "fs", root: SHARED_STORAGE },
  providers: { fake: true },
  listen: { host: LISTEN_HOST, port: 0 },
  gate: { resolverIps: ["10.220.53.1"], enforcerId: "int001-enforcer", enforcerRevision: "n001-1" },
  principalChannel: { secret: process.env.INT001_ASSERTION_SECRET },
  build: {
    adapter: {
      capability: {
        backend_id: "buildx-docker-container",
        backend_version: "0.30.1",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: process.env.INT001_BUILDER ?? "int001-builder",
      registry: { endpoint: REGISTRY, namespace: NAMESPACE, credentials_ref: process.env.INT001_DOCKER_CONFIG ?? null },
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
if (mode === "p2") {
  if (REVISION_DIGEST === "" || REVISION_MEDIA === "") throw new Error("p2 mode requires INT001_REVISION_DIGEST/_MEDIA");
  // Production service registration (G1 live). Retry fix 1: `requirements`
  // MUST be present so projectRuntimeRevisionDescription yields the runtime
  // projection (contracts prefault libc==null => undefined => legacy lane).
  // The repository is the pushed base image repository (int001/base — the
  // digest the verifier re-observes must exist in the throwaway registry).
  const revision = await system.cp.environmentDomain.runtimeRevisions.registerPrebuilt({
    principal: { tenant: "default", isAdmin: true },
    revisionId: `runtime-int001-${NAMESPACE}`,
    repository: `${REGISTRY_HOST}/${NAMESPACE}/base`,
    manifestDigest: REVISION_DIGEST,
    manifestMediaType: REVISION_MEDIA,
    platform: "linux/amd64",
    prebuiltIndex: `int001-${mode}`,
    requirements: { kernel_min: null, libc: "musl" },
  });
  seeded = {
    revision_id: revision.revision_id,
    state: revision.state,
    evidence_ref: revision.evidence_ref,
    repository: `${REGISTRY_HOST}/${NAMESPACE}/base`,
    manifest_digest: REVISION_DIGEST,
    manifest_media_type: REVISION_MEDIA,
    platform: "linux/amd64",
  };
  console.error(JSON.stringify({ role: "cp", registered: seeded }));
}

await system.cp.api.listen({ host: LISTEN_HOST, port: 0 });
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
console.log(JSON.stringify({
  role: "cp",
  pid: process.pid,
  url: `http://${LISTEN_HOST}:${addr.port}`,
  tmp,
  mode,
  seeded,
  capabilities,
  disabledCapabilities: disabled,
  environmentAgents: system.cp.environmentAgents != null,
}));
process.on("SIGTERM", () => {
  system.cp.stop();
  void system.cp.close().finally(() => process.exit(0));
});
