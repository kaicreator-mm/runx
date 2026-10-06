// WIR001-P3 CP entry (WSL tuple harness): the REAL S5 composition with gate
// + principal channel + the digest-pinned busybox revision seeded out-of-band
// (harness authority; RT003 owns it — recorded non-claim).
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
const root = process.env.P3_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { CliConfigSchema } = await import(f("packages/cli/src/config.ts"));
const { buildSystem } = await import(f("packages/cli/src/compose.ts"));
const contracts = await import(f("packages/contracts/src/index.ts"));
const tmp = mkdtempSync(path.join(tmpdir(), "p3-cp-"));
const DIGEST = "sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";
const config = CliConfigSchema.parse({
  deployment: "wir001-p3",
  homeRegion: "fake-east",
  agentSecret: process.env.P3_AGENT_SECRET,
  adminToken: "p3-admin-token",
  dbPath: path.join(tmp, "cp.sqlite"),
  storage: { scheme: "fs", root: path.join(tmp, "storage") },
  providers: { fake: true },
  listen: { host: "127.0.0.1", port: 0 },
  gate: { resolverIps: ["10.2.0.2"], enforcerId: "p3-enforcer", enforcerRevision: "n001-1" },
  principalChannel: { secret: process.env.P3_ASSERTION_SECRET },
  tuning: { intervals: { schedulerMs: 200, renewMs: 2000, observeMs: 1000, sweeperMs: 60000, poolMs: 60000, catalogMs: 600000 }, heartbeatIntervalSeconds: 1 },
});
const system = buildSystem(config, { dev: true, env: {} });
system.cp.store.insertPrebuiltReady(
  contracts.RuntimeRevisionRecordSchema.parse({
    contract_version: contracts.RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: "runtime-p3-busybox",
    tenant: "default",
    visibility: "tenant",
    source_kind: "prebuilt",
    prebuilt_index: "p3",
    platform: "linux/amd64",
    repository: "busybox",
    manifest_digest: DIGEST,
    manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: new Date().toISOString() },
    created_at: new Date().toISOString(),
  }),
);
await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
system.cp.start();
const addr = system.cp.api.server.address();
console.log(JSON.stringify({ role: "cp", pid: process.pid, url: `http://127.0.0.1:${addr.port}`, tmp, digest: DIGEST }));
process.on("SIGTERM", () => {
  system.cp.stop();
  void system.cp.close().finally(() => process.exit(0));
});
