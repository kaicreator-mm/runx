/**
 * Q01 (#356) real-environment E3 — v0.6 security/API authority qualification.
 *
 * Real deployment: the actual `createControlPlane` composition (Fastify app,
 * SQLite store, v0.6 command routes, HMAC shared-assertion channel) and the
 * actual admin server (`createAdminServer`, sessions + per-session CSRF) are
 * booted on real 127.0.0.1 TCP sockets and driven only through real HTTP
 * `fetch` calls. No fastify `inject`, no in-process handler calls.
 *
 * Oracles (Issue #356 / D-04 / CJ1 / CJ8):
 *   O1  signed foreign tenant -> 403 forbidden, zero effects
 *   O2  same-deployment same-tenant positive -> OK/ADMITTED
 *   O3  HTTP/MCP transport equivalence -> same resource_ref, one Job
 *   O4  command idempotency (fresh nonce, same keys) -> deduped, one Job
 *   O5  viewer role -> DENIED, zero effects
 *   O6  nonce replay -> 401 unauthenticated, no second effect
 *   O7  signed body tamper -> 403 forbidden, zero effects
 *   O8  forbidden authority in input (docker.sock / provider_secret /
 *       nested foreign tenant) -> 403 forbidden, zero effects
 *   O9  Admin signed transport (subject-bound) against the real CP
 *       application gateway -> admitted; on-wire subject swap -> rejected
 *   O10 Admin session user-auth + CSRF: wrong/missing _csrf -> 403,
 *       valid _csrf -> effect recorded once
 *   O11 v0.6 enabled without shared assertion channel -> 503 unavailable
 *
 * Usage: node --experimental-transform-types verify/v0.6-security-api/e3-real-deployment.mjs
 */
import { writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { makeHarness, makeSpec } from "../../packages/control-plane/test/fakes.ts";
import { V06_ROUTE_PATHS } from "../../packages/control-plane/src/api.ts";
import { applicationAssertionProof, matchApplicationRoute } from "../../packages/control-plane/src/application-gateway.ts";
import {
  createApplicationAssertionTransport,
  resolveApplicationPrincipal,
} from "../../packages/admin/src/application-api.ts";
import { createAdminServer } from "../../packages/admin/src/server.ts";
import { sha256Hex, stableStringify } from "../../packages/contracts/src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SECRET = "q01-e3-shared-assertion-secret-2345678901";
const TENANT = "q01-deploy";
const SUBJECT = { kind: "user", subject_id: "q01-user-7", username: "q01-operator" } as const;

const startedAt = new Date();
const events = [];
function log(event) {
  const entry = { t: new Date().toISOString(), ...event };
  events.push(entry);
  appendFileSync(join(HERE, "events.ndjson"), JSON.stringify(entry) + "\n");
  process.stdout.write(`[${entry.t}] ${entry.oracle ?? "setup"} ${entry.step}: ${entry.note}\n`);
}
function expect(condition, oracle, step, note, detail) {
  if (!condition) {
    log({ oracle, step, note: `FAIL ${note}`, detail });
    throw new Error(`ORACLE FAILED ${oracle} ${step}: ${note}`);
  }
  log({ oracle, step, note: `PASS ${note}`, detail });
}

function envelope(input) {
  const now = Date.now();
  const payload = {
    method: "POST",
    path: input.path,
    body_sha256: sha256Hex(stableStringify(input.request)),
    tenant: input.tenant ?? TENANT,
    role: input.role ?? "operator",
    issued_at: new Date(now - 1_000).toISOString(),
    expires_at: new Date(now + 60_000).toISOString(),
    nonce: input.nonce,
    operation_key: input.operationKey,
  };
  return {
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(SECRET, payload, input.subject ?? SUBJECT) },
    subject: input.subject ?? SUBJECT,
    [input.field]: input.request,
  };
}

function command(kind, idempotencyKey, jobKey, overrides = {}) {
  return {
    kind,
    request_id: `req-${idempotencyKey}`,
    idempotency_key: `cmd-${idempotencyKey}`,
    input: makeSpec({ job: { tenant: TENANT, idempotency_key: jobKey }, ...overrides }),
  };
}

const results = { oracles: {} };
const artifacts = { cp: null, admin: null, adminDbPath: null };

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, json, text };
}

async function main() {
  mkdirSync(HERE, { recursive: true });
  writeFileSync(join(HERE, "events.ndjson"), "");
  log({ step: "boot", note: "host facts", detail: { node: process.version, platform: process.platform, arch: process.arch, pid: process.pid } });

  // ---- Real CP deployment on a real socket --------------------------------
  const h = makeHarness(
    { deployment: TENANT, effectiveTenant: TENANT, principalChannel: { secret: SECRET } },
    { v06DeploymentDomain: { tenant: TENANT, deployment_id: TENANT } },
  );
  artifacts.cp = h;
  await h.cp.api.listen({ host: "127.0.0.1", port: 0 });
  const cpAddr = h.cp.api.server.address();
  const cpUrl = `http://127.0.0.1:${cpAddr.port}`;
  log({ step: "boot", note: `real CP listening on ${cpUrl} (Fastify bound TCP socket)`, detail: { cpUrl } });

  const jobsCount = () => h.jobs.list().length;
  const http = (body) => postJson(`${cpUrl}${V06_ROUTE_PATHS.httpCommand}`, body);
  const mcp = (body) => postJson(`${cpUrl}${V06_ROUTE_PATHS.mcpCommand}`, body);
  const env = (op, extra = {}) => envelope({ path: V06_ROUTE_PATHS[op === "http" ? "httpCommand" : "mcpCommand"], operationKey: `v06:${op}:command`, field: "command", ...extra });

  // O1 signed foreign tenant (HMAC valid over the foreign tenant payload)
  {
    const before = jobsCount();
    const res = await http(env("http", { nonce: "q01-o1-foreign", tenant: "tenant-foreign-q01", request: command("job.submit", "o1", "job-o1") }));
    expect(res.status === 403 && res.json?.error?.code === "forbidden", "O1_signed_foreign_tenant", "deny", `HTTP ${res.status} ${res.json?.error?.code ?? "?"}, effects before=${before} after=${jobsCount()}`, { body: res.json });
    expect(jobsCount() === before, "O1_signed_foreign_tenant", "zero_effect", `jobs=${jobsCount()}`);
  }

  // O2 same-deployment positive over the real wire
  {
    const res = await http(env("http", { nonce: "q01-o2-positive", request: command("job.submit", "o2", "job-o2") }));
    expect(res.status === 200 && res.json?.status === "OK" && res.json?.outcome?.phase === "ADMITTED", "O2_same_tenant_positive", "admit", `HTTP ${res.status} status=${res.json?.status} phase=${res.json?.outcome?.phase} ref=${res.json?.outcome?.resource_ref}`, { body: res.json });
    expect(jobsCount() === 1, "O2_same_tenant_positive", "one_job", `jobs=${jobsCount()}`);
    results.oracles.O2_resource_ref = res.json.outcome.resource_ref;
  }

  // O3 HTTP/MCP equivalence (fresh nonces, same command/job keys)
  {
    const viaHttp = await http(env("http", { nonce: "q01-o3-http", request: command("job.submit", "o3", "job-o3") }));
    const viaMcp = await mcp(env("mcp", { nonce: "q01-o3-mcp", request: command("job.submit", "o3", "job-o3") }));
    expect(
      viaHttp.status === 200 && viaMcp.status === 200 &&
      viaHttp.json?.outcome?.resource_ref === viaMcp.json?.outcome?.resource_ref,
      "O3_http_mcp_equivalence", "same_resource", `http ref=${viaHttp.json?.outcome?.resource_ref} mcp ref=${viaMcp.json?.outcome?.resource_ref}`,
      { http: viaHttp.json, mcp: viaMcp.json },
    );
    expect(jobsCount() === 2, "O3_http_mcp_equivalence", "one_new_job", `jobs=${jobsCount()} (was 1)`);
    results.oracles.O3_resource_ref = viaHttp.json.outcome.resource_ref;
  }

  // O4 command idempotency across a third fresh nonce
  {
    const again = await mcp(env("mcp", { nonce: "q01-o4-replay-fresh", request: command("job.submit", "o3", "job-o3") }));
    expect(
      again.status === 200 && again.json?.outcome?.resource_ref === results.oracles.O3_resource_ref,
      "O4_idempotency", "dedupe", `ref=${again.json?.outcome?.resource_ref} expected=${results.oracles.O3_resource_ref} jobs=${jobsCount()}`,
      { body: again.json },
    );
    expect(jobsCount() === 2, "O4_idempotency", "no_second_job", `jobs=${jobsCount()}`);
  }

  // O5 viewer role
  {
    const before = jobsCount();
    const res = await http(env("http", { nonce: "q01-o5-viewer", role: "viewer", request: command("job.submit", "o5", "job-o5") }));
    expect(res.status === 200 && res.json?.status === "DENIED", "O5_viewer_role", "denied", `HTTP ${res.status} status=${res.json?.status}`, { body: res.json });
    expect(jobsCount() === before, "O5_viewer_role", "zero_effect", `jobs=${jobsCount()}`);
  }

  // O6 nonce replay (identical wire bytes)
  {
    const before = jobsCount();
    const body = env("http", { nonce: "q01-o6-replay", request: command("job.submit", "o6", "job-o6") });
    const first = await http(body);
    expect(first.status === 200, "O6_nonce_replay", "first_ok", `HTTP ${first.status} jobs=${jobsCount()}`);
    const replay = await http(body);
    expect(replay.status === 401 && replay.json?.error?.code === "unauthenticated", "O6_nonce_replay", "replay_denied", `HTTP ${replay.status} ${replay.json?.error?.code}`, { body: replay.json });
    expect(jobsCount() === before + 1, "O6_nonce_replay", "single_effect", `jobs=${jobsCount()}`);
  }

  // O7 body tamper after signing
  {
    const before = jobsCount();
    const signed = env("http", { nonce: "q01-o7-tamper", request: command("job.submit", "o7", "job-o7") });
    const tampered = { ...signed, command: { ...signed.command, request_id: "req-tampered-by-attacker" } };
    const res = await http(tampered);
    expect(res.status === 403 && res.json?.error?.code === "forbidden", "O7_body_tamper", "deny", `HTTP ${res.status} ${res.json?.error?.code}`, { body: res.json });
    expect(jobsCount() === before, "O7_body_tamper", "zero_effect", `jobs=${jobsCount()}`);
  }

  // O8 forbidden authority content in the request input. The authority scan
  // runs before any handler/schema normalization, so raw (non-JobSpec) inputs
  // prove the gate rejects the authority itself, not a schema accident.
  {
    const before = jobsCount();
    const probes = [
      ["docker_sock_string", { mount_path: "/var/run/docker.sock" }],
      ["bearer_credential_string", { Authorization: "Bearer abc.def.ghi" }],
      ["private_key_string", { inline_key: "-----BEGIN RSA PRIVATE KEY-----" }],
      ["provider_secret_key", { provider_secret: "leak" }],
      ["nested_foreign_tenant", { build: { source: { tenant: "tenant-foreign-q01" } } }],
    ];
    for (const [name, rawInput] of probes) {
      const cmd = {
        kind: "job.submit",
        request_id: `req-o8-${name}`,
        idempotency_key: `cmd-o8-${name}`,
        input: rawInput,
      };
      const res = await http(env("http", { nonce: `q01-o8-${name}`, request: cmd }));
      expect(res.status === 403 && res.json?.error?.code === "forbidden", "O8_forbidden_authority", name, `HTTP ${res.status} ${res.json?.error?.code ?? res.json?.status ?? "?"}`, { body: res.json });
    }
    expect(jobsCount() === before, "O8_forbidden_authority", "zero_effect", `jobs=${jobsCount()}`);
  }

  // O9 real admin signed transport against the real CP application gateway
  // (server.ts registers /v1/application/invoke on the same live deployment)
  {
    const transport = createApplicationAssertionTransport({
      baseUrl: cpUrl,
      channel: { secret: SECRET },
      fetchImpl: fetch,
    });
    const principal = resolveApplicationPrincipal({ user: { id: 7, username: "q01-operator", role: "operator", tenant: TENANT }, via: "session" });
    const envListOpKey = matchApplicationRoute("GET", "/api/v1/environments")?.operationKey ?? "unknown:route";
    const res = await transport.invoke({
      method: "GET", path: "/api/v1/environments", body: "", query: undefined,
      principal, effectiveTenant: TENANT, operationKey: envListOpKey,
    });
    expect(res.body?.ok === true, "O9_admin_transport", "admitted", `HTTP ${res.status} ok=${res.body?.ok}`, { body: res.body });

    // On-wire subject swap on the real endpoint: the proof no longer covers
    // the riding subject, so verification must fail typed before effects.
    const payload = {
      method: "GET", path: "/api/v1/environments", body_sha256: sha256Hex(""),
      tenant: TENANT, role: "operator",
      issued_at: new Date(Date.now() - 1_000).toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      nonce: "q01-o9-swapped", operation_key: envListOpKey,
    };
    const swapped = await postJson(`${cpUrl}/v1/application/invoke`, {
      assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(SECRET, payload, SUBJECT) },
      principal: { tenant: TENANT, role: "operator", subject: { kind: "user", subject_id: "someone-else", username: "attacker" } },
      request: { method: "GET", path: "/api/v1/environments" },
    });
    expect(
      swapped.status !== 200 || swapped.json?.ok === false,
      "O9_admin_transport", "subject_swap_rejected", `HTTP ${swapped.status} ok=${swapped.json?.ok} error=${swapped.json?.error?.code ?? "?"}`,
      { body: swapped.json },
    );
  }

  await h.cp.close();

  // O10/O11 use separate deployments so the shared one above stays pristine.
  // O11 v0.6 enabled without the shared assertion channel -> fail closed 503
  {
    const h2 = makeHarness(
      { deployment: TENANT, effectiveTenant: TENANT },
      { v06DeploymentDomain: { tenant: TENANT, deployment_id: TENANT } },
    );
    await h2.cp.api.listen({ host: "127.0.0.1", port: 0 });
    const addr2 = h2.cp.api.server.address();
    const res = await postJson(`http://127.0.0.1:${addr2.port}${V06_ROUTE_PATHS.httpCommand}`, envelope({
      path: V06_ROUTE_PATHS.httpCommand, operationKey: "v06:http:command", field: "command",
      nonce: "q01-o11-no-channel", request: command("job.submit", "o11", "job-o11"),
    }));
    expect(res.status === 503 && res.json?.error?.code === "unavailable", "O11_missing_channel", "fail_closed", `HTTP ${res.status} ${res.json?.error?.code} jobs=${h2.jobs.list().length}`, { body: res.json });
    expect(h2.jobs.list().length === 0, "O11_missing_channel", "zero_effect", "jobs=0");
    await h2.cp.close();
  }

  // O10 real admin server: session user-auth + CSRF over real TCP
  {
    const adminDbPath = join(tmpdir(), `q01-admin-${Date.now()}.sqlite`);
    artifacts.adminDbPath = adminDbPath;
    const sshKeys = {
      added: [],
      list() { return this.added.map((k) => ({ name: k.name, isDefault: false })); },
      async add(name, key) { this.added.push({ name, key }); },
      async remove() {},
      async setDefault() {},
    };
    const admin = createAdminServer(
      { dbPath: adminDbPath, controlPlaneUrl: cpUrl, bootstrapPassword: "q01-bootstrap-Cs1fZm9p" },
      { sshKeys },
    );
    artifacts.admin = admin;
    await admin.app.listen({ host: "127.0.0.1", port: 0 });
    const adminUrl = `http://127.0.0.1:${admin.app.server.address().port}`;
    log({ step: "boot", note: `real admin server listening on ${adminUrl}` });

    // login (session bootstrap)
    const login = await fetch(`${adminUrl}/login`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=q01-bootstrap-Cs1fZm9p",
      redirect: "manual",
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    expect(login.status === 302 && cookie.startsWith("ecf_session="), "O10_admin_csrf", "login", `HTTP ${login.status} cookie=${cookie.slice(0, 24)}...`);

    // wrong CSRF -> 403 before any handler effect
    const bad = await fetch(`${adminUrl}/settings/keys/add`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "name=q01-key&publicKey=ssh-ed25519%20AAAAC3Nza&makeDefault=on&_csrf=wrong-token",
      redirect: "manual",
    });
    expect(bad.status === 403, "O10_admin_csrf", "wrong_csrf_denied", `HTTP ${bad.status} added=${sshKeys.added.length}`);

    // missing CSRF entirely -> 403
    const none = await fetch(`${adminUrl}/settings/keys/add`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "name=q01-key&publicKey=ssh-ed25519%20AAAAC3Nza",
      redirect: "manual",
    });
    expect(none.status === 403 && sshKeys.added.length === 0, "O10_admin_csrf", "missing_csrf_denied", `HTTP ${none.status} added=${sshKeys.added.length}`);

    // valid CSRF extracted from the rendered settings page -> effect exactly once
    const page = await fetch(`${adminUrl}/settings`, { headers: { cookie }, redirect: "manual" });
    const html = await page.text();
    const csrf = /name="_csrf" value="([^"]+)"/.exec(html)?.[1];
    expect(csrf != null, "O10_admin_csrf", "csrf_extracted", `token len=${csrf?.length ?? 0} pageStatus=${page.status} htmlLen=${html.length} hasForm=${html.includes("keys/add")}`, { head: html.slice(0, 300) });
    const ok = await fetch(`${adminUrl}/settings/keys/add`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ name: "q01-key", publicKey: "ssh-ed25519 AAAAC3Nza", makeDefault: "on", _csrf: csrf }).toString(),
      redirect: "manual",
    });
    expect(ok.status === 302 && sshKeys.added.length === 1 && sshKeys.added[0].name === "q01-key", "O10_admin_csrf", "valid_csrf_effect_once", `HTTP ${ok.status} added=${JSON.stringify(sshKeys.added)}`);
    await admin.app.close();
    admin.store.close();
  }

  results.verdict = "ALL_ORACLES_PASS";
  results.finishedAt = new Date().toISOString();
}

try {
  await main();
} catch (err) {
  results.verdict = "ORACLE_FAILURE";
  results.error = String(err?.stack ?? err);
} finally {
  try { await artifacts.cp?.cp?.close(); } catch { /* already closed */ }
  try { await artifacts.admin?.app?.close(); } catch { /* already closed */ }
  try { artifacts.admin?.store?.close(); } catch { /* already closed */ }
}

writeFileSync(join(HERE, "e3-result.json"), JSON.stringify({ startedAt: startedAt.toISOString(), ...results, events }, null, 2));
process.stdout.write(`\nVERDICT: ${results.verdict}\n`);
process.exit(results.verdict === "ALL_ORACLES_PASS" ? 0 : 1);
