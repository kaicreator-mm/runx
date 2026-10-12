// Q03 #310 harness — admin process entry (v0.5.1 successor lane).
//
// Runs the REAL admin server (createAdminServer) with the T01
// effectiveTenant pin and the W01 assertion channel secret shared with the
// CP principalChannel. Operator/viewer users are provisioned through the
// REAL AdminStore paths INTO the effective tenant (S01: a session user
// outside the effective tenant can never invoke). Session files are written
// ONCE to the creds dir (0600); passwords are random per run and never
// committed.
//
// Q03_WRONG_SECRET=1 starts the same server with a WRONG assertion secret —
// the wrong-signature negative subject (its invokes must 401 at the CP
// verifier before any K01 effect).
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.Q03_RUNX;
if (root == null || root === "") throw new Error("Q03_RUNX is required");
const cpUrl = process.env.Q03_CP_URL;
if (cpUrl == null || cpUrl === "") throw new Error("Q03_CP_URL is required");
const credsDir = process.env.Q03_CREDS_DIR;
if (credsDir == null || credsDir === "") throw new Error("Q03_CREDS_DIR is required");
const bootstrap = process.env.ECF_ADMIN_BOOTSTRAP_PASSWORD;
if (bootstrap == null || bootstrap === "") throw new Error("ECF_ADMIN_BOOTSTRAP_PASSWORD is required (fail-closed fresh DB)");
const TENANT = process.env.Q03_TENANT ?? "tenant-q03-t01";
const suffix = process.env.Q03_ADMIN_SUFFIX ?? "a";
mkdirSync(credsDir, { recursive: true });

const { createAdminServer } = await import(pathToFileURL(path.join(root, "packages/admin/src/server.ts")).href);
const rnd = () => Math.random().toString(36).slice(2, 12);
const opPassword = `q03-op-${rnd()}`;

const config = {
  host: "127.0.0.1",
  port: Number(process.env.Q03_ADMIN_PORT ?? 0),
  dbPath: process.env.Q03_ADMIN_DB ?? path.join(credsDir, `admin-${suffix}.sqlite`),
  controlPlaneUrl: cpUrl,
  controlPlaneAdminToken: process.env.Q03_ADMIN_TOKEN ?? "q03-admin-token",
  applicationAssertionSecret: process.env.Q03_WRONG_SECRET === "1"
    ? process.env.Q03_WRONG_SECRET_VALUE
    : process.env.Q03_ASSERTION_SECRET,
  effectiveTenant: TENANT,
  bootstrapPassword: bootstrap,
  reportsDir: path.join(credsDir, "reports"),
};
const { app, store } = createAdminServer(config);

const opName = `q03-op-${suffix}`;
store.createUser(opName, opPassword, "operator", TENANT);
const sessionOp = store.createSession(store.findUser(opName).id);
const w = (name, data) => writeFileSync(path.join(credsDir, name), data, { mode: 0o600 });
w(`passwords-${suffix}.json`, JSON.stringify({ [opName]: opPassword }));
w(`session-${suffix}.json`, JSON.stringify({ session: sessionOp.token, csrf: sessionOp.csrf, cookie: `ecf_session=${encodeURIComponent(sessionOp.token)}` }));
if (process.env.Q03_WRONG_SECRET !== "1") {
  // viewer (same effective tenant) — the RBAC negative subject (n-viewer).
  const viewerName = `q03-viewer-${suffix}`;
  const viewerPassword = `q03-viewer-${rnd()}`;
  store.createUser(viewerName, viewerPassword, "viewer", TENANT);
  const sessionViewer = store.createSession(store.findUser(viewerName).id);
  w(`passwords-${suffix}.json`, JSON.stringify({ [opName]: opPassword, [viewerName]: viewerPassword }));
  w(`session-viewer-${suffix}.json`, JSON.stringify({ session: sessionViewer.token, csrf: sessionViewer.csrf, cookie: `ecf_session=${encodeURIComponent(sessionViewer.token)}` }));
}

await app.listen({ host: config.host, port: config.port });
const address = app.server.address();
console.log(JSON.stringify({
  role: "admin",
  suffix,
  wrongSecret: process.env.Q03_WRONG_SECRET === "1",
  pid: process.pid,
  url: `http://${config.host}:${address.port}`,
  dbPath: config.dbPath,
  users: [`${opName}(operator,${TENANT})`],
}));
const bye = () => {
  void app.close().finally(() => process.exit(0));
};
process.on("SIGTERM", bye);
process.on("SIGINT", bye);
