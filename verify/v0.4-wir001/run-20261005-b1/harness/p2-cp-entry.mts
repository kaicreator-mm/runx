/**
 * WIR001-P2/F3/F4/N2 control-plane process entry (harness, public-safe).
 *
 * Runs the REAL S5 composition path (packages/cli buildSystem →
 * createControlPlane → the WIR001 environment domain + API002 application
 * gateway) as a standalone HTTP process: durable fs storage, gate configured,
 * principal assertion channel configured. A READY runtime revision is seeded
 * OUT OF BAND by the harness via store.insertPrebuiltReady for the
 * environment legs (RT003 owns this authority; the production verifier is
 * fail-closed disabled pending the owner follow-up — recorded non-claim).
 *
 * Secrets: never logged, never echoed. Reads topology from env only.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const root = process.env.WIR001_ROOT;
if (root == null || root === "") throw new Error("WIR001_ROOT is required");
const requireFromRoot = createRequire(pathToFileURL(path.join(root, "package.json")).href);
const { CliConfigSchema } = await import(pathToFileURL(path.join(root, "packages/cli/src/config.ts")).href);
const { buildSystem } = await import(pathToFileURL(path.join(root, "packages/cli/src/compose.ts")).href);
const contracts = await import(pathToFileURL(path.join(root, "packages/contracts/src/index.ts")).href);

const PORT = Number(process.env.WIR001_CP_PORT ?? 0);
const ASSERTION_SECRET = process.env.WIR001_ASSERTION_SECRET;
const AGENT_SECRET = process.env.WIR001_AGENT_SECRET;
if (ASSERTION_SECRET == null || AGENT_SECRET == null) throw new Error("channel/agent secrets required");

const tmp = mkdtempSync(path.join(tmpdir(), "wir001-p2-cp-"));
const DIGEST = contracts.ManifestDigestSchema.parse(`sha256:${"b".repeat(64)}`);
const MEDIA = contracts.ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const REVISION_ID = "runtime-wir001-p2";
const REPOSITORY = "busybox";
const PLATFORM = "linux/amd64";

const config = CliConfigSchema.parse({
  deployment: "wir001-p2",
  homeRegion: "fake-east",
  agentSecret: AGENT_SECRET,
  adminToken: "wir001-p2-admin-token",
  dbPath: path.join(tmp, "cp.sqlite"),
  storage: { scheme: "fs", root: path.join(tmp, "storage") },
  providers: { fake: true },
  listen: { host: "127.0.0.1", port: PORT },
  gate: {
    resolverIps: ["10.2.0.2"],
    proxyEndpoints: [],
    internalCidrs: ["10.221.0.0/16"],
    metadataEndpoints: [],
    enforcerId: "wir001-p2-enforcer",
    enforcerRevision: "n001-1",
    heartbeatTimeoutMs: 3000,
  },
  principalChannel: { secret: ASSERTION_SECRET },
  tuning: {
    intervals: { schedulerMs: 200, renewMs: 2000, observeMs: 1000, sweeperMs: 60000, poolMs: 60000, catalogMs: 600000 },
    heartbeatIntervalSeconds: 1,
  },
});

const system = buildSystem(config, { dev: true, env: {} });

// Harness observability only: surface the error CLASS behind the gateway's
// sanitized outcomes (never payloads/secrets) so smoke diagnostics are honest.
if (system.cp.environmentDomain != null) {
  const env = system.cp.environmentDomain.environments as unknown as Record<string, unknown>;
  const original = (env.create as (...args: unknown[]) => Promise<unknown>).bind(system.cp.environmentDomain!.environments);
  env.create = async (...args: unknown[]) => {
    console.error("[harness] environments.create called");
    try {
      return await original(...args);
    } catch (error) {
      console.error(`[harness] environments.create threw: ${error instanceof Error ? `${error.name}: ${error.message.slice(0, 300)}` : String(error)}`);
      throw error;
    }
  };
}

// Harness-authority seed (recorded non-claim): a deployment registers its
// runtime revisions out of band; RT003 owns this authority.
system.cp.store.insertPrebuiltReady(
  contracts.RuntimeRevisionRecordSchema.parse({
    contract_version: contracts.RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: REVISION_ID,
    tenant: "default",
    visibility: "tenant",
    source_kind: "prebuilt",
    prebuilt_index: "wir001-p2",
    platform: PLATFORM,
    repository: REPOSITORY,
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: new Date().toISOString() },
    created_at: new Date().toISOString(),
  }),
);

await system.cp.api.listen({ host: "127.0.0.1", port: PORT });
system.cp.start();
const addr = system.cp.api.server.address();
const url = `http://127.0.0.1:${typeof addr === "object" && addr !== null ? addr.port : PORT}`;

const disabled: string[] = [];
if (system.cp.environmentDomain != null) {
  const composition = await import(pathToFileURL(path.join(root, "packages/control-plane/src/composition.ts")).href);
  for (const entry of composition.disabledCapabilityReasons(system.cp.environmentDomain.capabilityStatus)) {
    disabled.push(`${entry.capability}:${entry.reason}`);
  }
}

console.log(
  JSON.stringify({
    role: "cp",
    pid: process.pid,
    url,
    dbPath: config.dbPath,
    storage: "fs",
    gate: true,
    principalChannel: true,
    environmentDomain: system.cp.environmentDomain != null,
    environmentAgents: system.cp.environmentAgents != null,
    revision: { revision_id: REVISION_ID, repository: REPOSITORY, manifest_digest: DIGEST, platform: PLATFORM },
    disabledCapabilities: disabled,
  }),
);

process.on("SIGTERM", () => {
  system.cp.stop();
  void system.cp.close().finally(() => process.exit(0));
});
