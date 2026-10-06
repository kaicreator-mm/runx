// INT001 harness — admin process entry (Windows loopback AND WSL tuple).
//
// Runs the REAL admin server (createAdminServer: session `ecf_session` +
// CSRF + the API002 application adapter routes /api/v1/** + the UX001/UX002
// pages) as a standalone HTTP listener with controlPlaneUrl pointed at the
// CP process and ECF_APPLICATION_ASSERTION_SECRET shared with the CP
// principal channel. Bootstrap password arrives via env (fail-closed product
// behavior on a fresh DB otherwise); never logged, never committed.
//
// Users/tenants are provisioned through the REAL admin store paths (p4
// precedent): tenant A ("default") operator + viewer; tenant B
// ("tenant-b") operator + machine API token (for INT001-N8 cross-tenant).
// Credentials are written ONCE to INT001_CREDS_DIR files (0600) for the
// drivers/browser legs; never stdout. The browser operator leg logs in
// through the real /login form (UI truth), not the seeded session.
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.INT001_ROOT;
if (root == null || root === "") throw new Error("INT001_ROOT is required");
const cpUrl = process.env.INT001_CP_URL;
if (cpUrl == null || cpUrl === "") throw new Error("INT001_CP_URL is required");
const credsDir = process.env.INT001_CREDS_DIR;
if (credsDir == null || credsDir === "") throw new Error("INT001_CREDS_DIR is required");
const bootstrap = process.env.ECF_ADMIN_BOOTSTRAP_PASSWORD;
if (bootstrap == null || bootstrap === "") throw new Error("ECF_ADMIN_BOOTSTRAP_PASSWORD is required (fail-closed fresh DB)");
mkdirSync(credsDir, { recursive: true });

const { createAdminServer } = await import(pathToFileURL(path.join(root, "packages/admin/src/server.ts")).href);
const rnd = () => Math.random().toString(36).slice(2, 12);
const passwords = {
  opA: `int001-op-${rnd()}`,
  viewerA: `int001-viewer-${rnd()}`,
  opB: `int001-opb-${rnd()}`,
  admin: bootstrap,
};

const config = {
  host: process.env.INT001_ADMIN_HOST ?? "127.0.0.1",
  port: Number(process.env.INT001_ADMIN_PORT ?? 0),
  dbPath: process.env.INT001_ADMIN_DB ?? path.join(credsDir, "admin.sqlite"),
  controlPlaneUrl: cpUrl,
  applicationAssertionSecret: process.env.ECF_APPLICATION_ASSERTION_SECRET ?? undefined,
  bootstrapPassword: bootstrap,
  reportsDir: path.join(credsDir, "reports"),
};
const { app, store } = createAdminServer(config);

// Real-path user provisioning (p4-admin-entry precedent).
store.createUser("int001-op", passwords.opA, "operator", "default");
store.createUser("int001-viewer", passwords.viewerA, "viewer", "default");
store.createUser("int001-opb", passwords.opB, "operator", "tenant-b");
const machineTokenA = store.createApiToken("int001-machine", "operator", "default").token;
const machineTokenB = store.createApiToken("int001-machine-b", "operator", "tenant-b").token;
const machineTokenViewerA = store.createApiToken("int001-machine-viewer", "viewer", "default").token;
const sessionA = store.createSession(store.findUser("int001-op").id);
const sessionViewerA = store.createSession(store.findUser("int001-viewer").id);
const sessionB = store.createSession(store.findUser("int001-opb").id);

const w = (name, data, mode = 0o600) => writeFileSync(path.join(credsDir, name), data, { mode });
w("passwords.json", JSON.stringify(passwords));
w("token-a.txt", machineTokenA);
w("token-b.txt", machineTokenB);
w("token-viewer-a.txt", machineTokenViewerA);
w("session-a.json", JSON.stringify({ session: sessionA.token, csrf: sessionA.csrf, cookie: `ecf_session=${encodeURIComponent(sessionA.token)}` }));
w("session-viewer-a.json", JSON.stringify({ session: sessionViewerA.token, csrf: sessionViewerA.csrf, cookie: `ecf_session=${encodeURIComponent(sessionViewerA.token)}` }));
w("session-b.json", JSON.stringify({ session: sessionB.token, csrf: sessionB.csrf, cookie: `ecf_session=${encodeURIComponent(sessionB.token)}` }));

await app.listen({ host: config.host, port: config.port });
const address = app.server.address();
console.log(JSON.stringify({
  role: "admin",
  pid: process.pid,
  url: `http://${config.host}:${address.port}`,
  dbPath: config.dbPath,
  users: ["int001-op(operator,default)", "int001-viewer(viewer,default)", "int001-opb(operator,tenant-b)"],
}));
const bye = () => {
  void app.close().finally(() => process.exit(0));
};
process.on("SIGTERM", bye);
process.on("SIGINT", bye);
