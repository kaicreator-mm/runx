/**
 * W01 real CP route composition: HTTP Fastify invoke → genuine C02 verifier
 * → K01 claim. No S0 action vocabulary or CP bearer identity substitution.
 */
import { describe, expect, it } from "vitest";
import { JOB_FROM_REVISION_CONTRACT_VERSION, sha256Hex } from "@ecf/contracts";
import { applicationAssertionProof } from "../src/application-gateway.ts";
import { makeHarness } from "./fakes.ts";

const TENANT = "tenant-w01";
const FOREIGN = "tenant-w01-foreign";
const SECRET = "w01-real-hmac-assertion-secret-0123456789abcdef";
const PATH = "/v1/job-from-revision/invoke";
const SUBJECT = { kind: "user" as const, subject_id: "42", username: "operator-w01" };

function invoke(h: ReturnType<typeof makeHarness>, options: { secret?: string; tenant?: string; role?: "operator" | "viewer"; nonce?: string } = {}) {
  const tenant = options.tenant ?? TENANT;
  const role = options.role ?? "operator";
  const body = JSON.stringify({
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    revision_id: "rev-w01-no-such-ready",
    idempotency_key: "w01-bound-key",
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null },
  });
  const issuedAt = h.clock.now;
  const payload = {
    method: "POST" as const, path: PATH, body_sha256: sha256Hex(body),
    tenant, role, issued_at: issuedAt,
    expires_at: new Date(Date.parse(issuedAt) + 60_000).toISOString(),
    nonce: options.nonce ?? "w01-nonce-" + Math.random(),
    operation_key: "job-from-revision:create",
  };
  return {
    assertion: {
      key_id: "application-assertion-v1",
      payload,
      proof: applicationAssertionProof(options.secret ?? SECRET, payload, SUBJECT),
    },
    principal: { tenant, role, subject: SUBJECT },
    request: { method: "POST", path: PATH, body },
  };
}

describe("W01 real CP internal invoke registration", () => {
  it("unconfigured effective tenant remains unavailable with zero K01 mutation", async () => {
    const h = makeHarness({ principalChannel: { secret: SECRET } });
    try {
      const out = await h.api.inject({ method: "POST", url: PATH, payload: invoke(h) });
      expect(out.statusCode).toBe(503);
      expect(out.json()).toMatchObject({ ok: false, failure: { code: "unavailable" } });
      expect(h.store.listJobs({ tenant: TENANT })).toHaveLength(0);
    } finally { await h.cp.close(); }
  });

  it("missing verifier refuses signed C02 route, not a CP service bearer fallback", async () => {
    const h = makeHarness({ effectiveTenant: TENANT, adminToken: "bare-cp-service-token" });
    // JIT clock agrees with the production nonce verifier wall clock.
    h.clock.set(new Date().toISOString());
    try {
      const out = await h.api.inject({
        method: "POST", url: PATH,
        headers: { authorization: "Bearer bare-cp-service-token" },
        payload: invoke(h),
      });
      expect(out.statusCode).toBe(503);
      expect(out.json()).toMatchObject({ ok: false, failure: { code: "unavailable" } });
      expect(h.store.listJobs({ tenant: TENANT })).toHaveLength(0);
    } finally { await h.cp.close(); }
  });

  it("genuinely verified subject reaches K01 and foreign/missing READY is not_visible", async () => {
    const h = makeHarness({ effectiveTenant: TENANT, principalChannel: { secret: SECRET } });
    // JIT clock agrees with the production nonce verifier wall clock.
    h.clock.set(new Date().toISOString());
    try {
      const out = await h.api.inject({ method: "POST", url: PATH, payload: invoke(h) });
      expect(out.statusCode).toBe(404);
      expect(out.json()).toMatchObject({ ok: false, failure: { code: "not_visible" } });
      expect(h.store.listJobs({ tenant: TENANT })).toHaveLength(0);
    } finally { await h.cp.close(); }
  });

  it("invalid HMAC and foreign tenant cannot call K01", async () => {
    const h = makeHarness({ effectiveTenant: TENANT, principalChannel: { secret: SECRET } });
    // JIT clock agrees with the production nonce verifier wall clock.
    h.clock.set(new Date().toISOString());
    try {
      const forged = await h.api.inject({ method: "POST", url: PATH, payload: invoke(h, { secret: "wrong-secret-that-is-long-enough" }) });
      expect(forged.statusCode).toBeGreaterThanOrEqual(400);
      expect(forged.json().ok).toBe(false);
      const foreign = await h.api.inject({ method: "POST", url: PATH, payload: invoke(h, { tenant: FOREIGN }) });
      expect(foreign.statusCode).toBe(403);
      expect(foreign.json()).toMatchObject({ ok: false, failure: { code: "forbidden" } });
      expect(h.store.listJobs({ tenant: TENANT })).toHaveLength(0);
    } finally { await h.cp.close(); }
  });

  it("the S0 /v1/health root remains separately registered", async () => {
    const h = makeHarness({ effectiveTenant: TENANT, principalChannel: { secret: SECRET } });
    // JIT clock agrees with the production nonce verifier wall clock.
    h.clock.set(new Date().toISOString());
    try {
      const out = await h.api.inject({ method: "GET", url: "/v1/health" });
      expect(out.statusCode).toBe(200);
    } finally { await h.cp.close(); }
  });
});
