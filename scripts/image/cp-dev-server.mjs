#!/usr/bin/env node
// cp-dev-server.mjs — I001 R2 validation driver: boot the REAL Control Plane
// (production server/api code, SQLite-backed D002 store) for the formal
// NodeImage registration step of the evidence chain.
//
// This is validation tooling, not candidate image code: it composes the same
// packages the CLI composes (compose.ts/buildSystem — the composition root)
// with a dev/fake provider registry, an admin token from ECF_ADMIN_TOKEN and a
// SQLite db at ECF_DB_PATH, then listens on ECF_LISTEN_HOST:ECF_LISTEN_PORT
// (127.0.0.1:0 → ephemeral) and prints the bound URL + the sqlite path so the
// smoke driver can register a NodeImage revision against a real CP instance.
//
// Run with Node >= 24 (type stripping): node scripts/image/cp-dev-server.mjs
import { randomBytes } from "node:crypto";
import { CliConfigSchema } from "../../packages/cli/src/config.ts";
import { buildSystem } from "../../packages/cli/src/compose.ts";

const dbPath = process.env.ECF_DB_PATH;
const adminToken = process.env.ECF_ADMIN_TOKEN;
if (!dbPath || !adminToken) {
  console.error("cp-dev: ECF_DB_PATH and ECF_ADMIN_TOKEN are required");
  process.exit(2);
}
const deployment = process.env.ECF_DEPLOYMENT ?? "i001-validation";
const host = process.env.ECF_LISTEN_HOST ?? "127.0.0.1";
const port = Number(process.env.ECF_LISTEN_PORT ?? "0");
// Ephemeral in-memory HMAC secret for this validation-only composition
// (never logged, never written); override with ECF_AGENT_SECRET if needed.
const agentSecret = process.env.ECF_AGENT_SECRET ?? randomBytes(32).toString("hex");

const config = CliConfigSchema.parse({
  deployment,
  homeRegion: "ap-southeast-1",
  agentSecret,
  adminToken,
  dbPath,
  storage: { scheme: "mem" },
  providers: { fake: true },
  listen: { host, port },
});

const system = buildSystem(config, { dev: true, env: {} });
await system.cp.api.listen({ host, port });
system.cp.start();
const addr = system.cp.api.server.address();
const url = `http://${addr.address}:${addr.port}`;
console.log(`cp-dev: control plane up at ${url} (deployment=${deployment}, db=${dbPath})`);
console.log(`cp-dev: pid=${process.pid}`);

const shutdown = () => {
  console.log("cp-dev: shutting down");
  void system.cp.api.close().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
