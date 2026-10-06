// INT001 harness — Windows loopback CP process entry (API002-P4 topology
// family: N3/N4/N7/N8 + UI-truth legs; no gated execution required).
//
// Runs the REAL S5 composition (cli buildSystem) on 127.0.0.1 with durable fs
// storage, the assertion channel and the fake/fixed-pool providers. NO build
// group (no docker on this leg): the READY revision fixture is seeded OUT OF
// BAND through store.insertPrebuiltReady WITH `requirements` — the Q7 trusted
// fixture authority (recorded non-claim: verifier-produced READY revisions
// are seeded by harness authority here; the CJ build step itself is proven
// real-build-only on the WSL tuple in run-wsl-cj).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.INT001_ROOT;
if (root == null || root === "") throw new Error("INT001_ROOT is required");
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { CliConfigSchema } = await import(f("packages/cli/src/config.ts"));
const { buildSystem } = await import(f("packages/cli/src/compose.ts"));
const contracts = await import(f("packages/contracts/src/index.ts"));
const composition = await import(f("packages/control-plane/src/composition.ts"));

const tmp = mkdtempSync(path.join(tmpdir(), "int001-win-cp-"));
const DIGEST = contracts.ManifestDigestSchema.parse(`sha256:${"c".repeat(64)}`);
const MEDIA = contracts.ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const REVISION_ID = process.env.INT001_FIXTURE_REVISION ?? "runtime-int001-win-fixture";

const config = CliConfigSchema.parse({
  deployment: "int001-win",
  homeRegion: "fake-east",
  agentSecret: process.env.INT001_AGENT_SECRET,
  adminToken: process.env.INT001_ADMIN_TOKEN ?? "int001-admin-token",
  dbPath: path.join(tmp, "cp.sqlite"),
  storage: { scheme: "fs", root: path.join(tmp, "storage") },
  providers: { fake: true },
  listen: { host: "127.0.0.1", port: Number(process.env.INT001_CP_PORT ?? 0) },
  gate: { resolverIps: ["10.220.53.1"], enforcerId: "int001-win-enforcer", enforcerRevision: "n001-1" },
  principalChannel: { secret: process.env.INT001_ASSERTION_SECRET },
  tuning: { intervals: { schedulerMs: 200, renewMs: 2000, observeMs: 1000, sweeperMs: 60000, poolMs: 60000, catalogMs: 600000 }, heartbeatIntervalSeconds: 1 },
});
const system = buildSystem(config, { dev: true, env: {} });

// Q7 trusted fixture (recorded non-claim): out-of-band READY revision with
// `requirements` so the gateway runtime projection is defined.
system.cp.store.insertPrebuiltReady(contracts.RuntimeRevisionRecordSchema.parse({
  contract_version: contracts.RUNTIME_REVISION_CONTRACT_VERSION,
  revision_id: REVISION_ID,
  tenant: "default",
  visibility: "tenant",
  source_kind: "prebuilt",
  prebuilt_index: "int001-win",
  platform: "linux/amd64",
  repository: "registry.int001.test/int001/busybox",
  manifest_digest: DIGEST,
  manifest_media_type: MEDIA,
  requirements: { kernel_min: null, libc: "musl" },
  state: "READY",
  publication: { complete: true, platform_verified: true, verified_at: new Date().toISOString() },
  created_at: new Date().toISOString(),
}));

await system.cp.api.listen({ host: "127.0.0.1", port: Number(process.env.INT001_CP_PORT ?? 0) });
system.cp.start();
const addr = system.cp.api.server.address();
const disabled = [];
if (system.cp.environmentDomain != null) {
  for (const entry of composition.disabledCapabilityReasons(system.cp.environmentDomain.capabilityStatus)) {
    disabled.push(`${entry.capability}:${entry.reason}`);
  }
}
console.log(JSON.stringify({
  role: "cp",
  pid: process.pid,
  url: `http://127.0.0.1:${addr.port}`,
  dbPath: config.dbPath,
  revision: { revision_id: REVISION_ID, repository: "registry.int001.test/int001/busybox", manifest_digest: DIGEST, seeded: "insertPrebuiltReady (Q7 fixture, recorded non-claim)" },
  disabledCapabilities: disabled,
  environmentAgents: system.cp.environmentAgents != null,
}));
process.on("SIGTERM", () => {
  system.cp.stop();
  void system.cp.close().finally(() => process.exit(0));
});
