/**
 * API002-P4 admin process entry (harness, public-safe).
 *
 * Runs the real admin Fastify server (createAdminServer — the S4-registered
 * application routes included) as a standalone HTTP listener on 127.0.0.1,
 * with controlPlaneUrl pointed at the CP process port. The shared assertion
 * secret arrives via ECF_APPLICATION_ASSERTION_SECRET (same env name as the
 * CP process — provenance recorded, value never printed).
 *
 * Seeds one operator user + one machine api token; the plaintext token and
 * the operator session are written ONCE to the P4_TOKEN_FILE /
 * P4_SESSION_FILE paths for the driver (never stdout).
 */
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const base = process.env.P4_PKG_DIR;
if (base == null || base === "") throw new Error("P4_PKG_DIR is required");
const { createAdminServer } = await import(pathToFileURL(join(base, "src/server.ts")).href);
const cpUrl = process.env.P4_CP_URL;
if (cpUrl == null || cpUrl === "") throw new Error("P4_CP_URL is required");
const tokenFile = process.env.P4_TOKEN_FILE;
const sessionFile = process.env.P4_SESSION_FILE;
const dbPath = process.env.P4_ADMIN_DB;
if (tokenFile == null || sessionFile == null || dbPath == null) {
  throw new Error("P4_TOKEN_FILE, P4_SESSION_FILE and P4_ADMIN_DB are required");
}
const config = {
  host: "127.0.0.1",
  port: Number(process.env.P4_ADMIN_PORT ?? 0),
  dbPath,
  controlPlaneUrl: cpUrl,
  applicationAssertionSecret: process.env.ECF_APPLICATION_ASSERTION_SECRET ?? undefined,
  bootstrapPassword: `p4-bootstrap-${Math.random().toString(36).slice(2, 10)}`,
};
const { app, store } = createAdminServer(config);
store.createUser("p4-operator", `p4-op-${Math.random().toString(36).slice(2, 12)}`, "operator", "p4-tenant");
const token = store.createApiToken("p4-machine", "operator", "p4-tenant").token;
const session = store.createSession(store.findUser("p4-operator").id);
writeFileSync(tokenFile, token, { mode: 0o600 });
writeFileSync(sessionFile, JSON.stringify({ session: session.token, csrf: session.csrf }), { mode: 0o600 });
app
  .listen({ host: "127.0.0.1", port: config.port })
  .then((address) => {
    console.log(JSON.stringify({ role: "admin", pid: process.pid, address, verifierConfigured: process.env.ECF_APPLICATION_ASSERTION_SECRET != null }));
  })
  .catch((error) => {
    console.error(String(error));
    process.exit(1);
  });
