/**
 * API002-P4 driver (harness, public-safe). Pure fetch against the two real
 * HTTP listeners. Prints one PASS/FAIL line per oracle; exit 0 iff all pass.
 * Never prints credential values (session cookie, api token, secret).
 */
const ADMIN = process.env.P4_ADMIN_URL;
const CP = process.env.P4_CP_URL;
const TOKEN_FILE = process.env.P4_TOKEN_FILE;
const SESSION_FILE = process.env.P4_SESSION_FILE;
const PHASE = process.env.P4_PHASE; // "closed" | "live"

import { readFileSync } from "node:fs";

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`PASS ${name}${detail ? ` :: ${detail}` : ""}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? ` :: ${detail}` : ""}`);
  }
}

const API_VERSION = "0.4.0-api001-r1";
const WORKSPACE = {
  root: "/workspace",
  excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"],
};

async function json(method, url, { headers = {}, payload } = {}) {
  const response = await fetch(url, {
    method,
    headers: { ...headers, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

function keyIdOf(assertion) {
  return assertion?.key_id ?? null;
}

async function main() {
  check("topology", Boolean(ADMIN && CP), `admin=${ADMIN} cp=${CP} phase=${PHASE}`);

  if (PHASE === "closed") {
    // API002-N6 over the real wire: CP verifier unconfigured -> typed 503 for
    // an AUTHENTICATED caller (the requireRole gate runs first; the
    // fail-closed transport/verifier outcome is the authoritative denial).
    const session = JSON.parse(readFileSync(SESSION_FILE, "utf8"));
    const read = await json("GET", `${ADMIN}/api/v1/environments`, {
      headers: { cookie: `ecf_session=${encodeURIComponent(session.session)}` },
    });
    check("N6 closed-route-503", read.status === 503 && read.body?.error?.code === "unavailable", JSON.stringify(read.body));
    // legacy admin surface identical
    const loginPage = await fetch(`${ADMIN}/login`);
    check("N6 legacy-route-200", loginPage.status === 200);
    return;
  }

  // ---- live phase: real signed assertions over real HTTP -------------------
  const token = readFileSync(TOKEN_FILE, "utf8").trim();
  const session = JSON.parse(readFileSync(SESSION_FILE, "utf8"));
  const sessionHeaders = { cookie: `ecf_session=${encodeURIComponent(session.session)}` };

  // API002-P4 operator-session variant: list (read) crosses the channel.
  const list = await json("GET", `${ADMIN}/api/v1/environments`, { headers: sessionHeaders });
  check("P4 session-list-200", list.status === 200 && list.body?.api_version === API_VERSION, `status=${list.status}`);

  // operator create -> durable op over the real channel (session POSTs carry
  // the per-session CSRF field, existing requireRole discipline)
  const created = await json("POST", `${ADMIN}/api/v1/environments`, {
    headers: sessionHeaders,
    payload: {
      api_version: API_VERSION,
      idempotency_key: `p4-create-${Date.now()}`,
      revision_id: "rev-p4-ready",
      workspace: WORKSPACE,
      compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
      network: {},
      _csrf: session.csrf,
    },
  });
  check("P4 session-create-200", created.status === 200 && created.body?.operation?.phase === "ADMITTED", `status=${created.status}`);
  const envId = created.body?.operation?.env_id;

  // detail read
  const detail = await json("GET", `${ADMIN}/api/v1/environments/${envId}`, { headers: sessionHeaders });
  check("P4 session-detail-200", detail.status === 200 && detail.body?.environment?.environment?.env_id === envId, `status=${detail.status}`);

  // poll the CREATE op (nested route, env-row-first)
  const poll = await json("GET", `${ADMIN}/api/v1/environments/${envId}/operations/${created.body.operation.op_id}`, { headers: sessionHeaders });
  check("P4 session-poll-200", poll.status === 200 && poll.body?.outcome?.state === "accepted", `status=${poll.status}`);

  // API002-P4 machine-Bearer variant: same channel, no CSRF.
  const machineList = await json("GET", `${ADMIN}/api/v1/environments`, { headers: { authorization: `Bearer ${token}` } });
  check("P4 machine-list-200", machineList.status === 200 && Array.isArray(machineList.body?.environments), `status=${machineList.status}`);
  const machineCreate = await json("POST", `${ADMIN}/api/v1/environments`, {
    headers: { authorization: `Bearer ${token}` },
    payload: {
      api_version: API_VERSION,
      idempotency_key: `p4-machine-create-${Date.now()}`,
      revision_id: "rev-p4-ready",
      workspace: WORKSPACE,
      compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
      network: {},
    },
  });
  check("P4 machine-create-200", machineCreate.status === 200 && machineCreate.body?.operation?.phase === "ADMITTED", `status=${machineCreate.status}`);

  // forged scope carrier: X-Tenant header never read (effective tenant fixed)
  const forged = await fetch(`${ADMIN}/api/v1/environments`, { headers: { ...sessionHeaders, "x-tenant": "other-tenant", "x-role": "admin" } });
  check("N4 forged-headers-ignored", forged.status === 200);

  // guessed env id -> pinned not_visible 404
  const guessed = await json("GET", `${ADMIN}/api/v1/environments/env-p4-guess`, { headers: sessionHeaders });
  check(
    "N2 guessed-not-visible",
    guessed.status === 404 && guessed.body?.error?.code === "not_visible" && guessed.body?.error?.message === "resource not visible" && guessed.body?.error?.operation_id === null,
    `status=${guessed.status}`,
  );

  // session mutation without CSRF -> 403 before any CP call
  const noCsrf = await fetch(`${ADMIN}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: sessionHeaders.cookie },
    body: JSON.stringify({ api_version: API_VERSION, idempotency_key: `p4-nocsrf-${Date.now()}`, revision_id: "rev-p4-ready", workspace: WORKSPACE, compute: { cpu: 1, memory_gib: 2, max_seconds: 600 }, network: {} }),
  });
  check("N7 no-csrf-403", noCsrf.status === 403);

  // viewer machine token cannot mutate
  // (operator token used for mutation above; the denial matrix is covered in
  // the suites — here the channel variant is the oracle)

  // CP direct: bare service-token body (no assertion) -> typed invalid, no domain call
  const bare = await json("POST", `${CP}/v1/application/invoke`, { payload: { service_token: "Bearer x", tenant: "p4-tenant" } });
  check("P4 cp-direct-bare-invalid", bare.status === 200 && bare.body?.ok === false && bare.body?.error?.code === "invalid", JSON.stringify(bare.body));

  // CP direct: tampered proof -> unauthenticated (at the CP boundary; the
  // admin signs internally so a client-side tamper is not reproducible —
  // this create re-checks the channel before the direct-CP negatives)
  const stolen = await json("POST", `${ADMIN}/api/v1/environments`, { headers: sessionHeaders, payload: {
    api_version: API_VERSION, idempotency_key: `p4-tamper-${Date.now()}`, revision_id: "rev-p4-ready", workspace: WORKSPACE, compute: { cpu: 1, memory_gib: 2, max_seconds: 600 }, network: {}, _csrf: session.csrf,
  } });
  check("P4 pre-tamper-ok", stolen.status === 200);
  // Re-drive the same envelope with a mutated assertion is not reproducible
  // from the client (the admin signs internally); the tamper matrix is proven
  // at the gateway boundary in the CP suite. Channel-level negatives:
  const unknownRoute = await json("GET", `${ADMIN}/api/v1/environments/x/operations/y`, { headers: sessionHeaders });
  check("N2 foreign-op-not-visible", unknownRoute.status === 404 && unknownRoute.body?.error?.code === "not_visible");

  console.log(`SUMMARY passed=${passed} failed=${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(String(error));
  process.exit(1);
});
void keyIdOf;
