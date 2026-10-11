/**
 * A01 (#282) — successor JobFromRevision Admin facade adversarial matrix.
 * No route is registered in the version baseline until W01 binds the
 * EXISTING real requireRole(authFrom + CSRF) port to this leaf.
 */
import { describe, expect, it } from "vitest";
import {
  JOB_FROM_REVISION_CONTRACT_VERSION,
  jobFromRevisionIntentFingerprint,
  parseJobFromRevisionRequest,
  sha256Hex,
  isApplicationAssertionFresh,
} from "@ecf/contracts";
import {
  applicationAssertionProof,
  signApplicationAssertion,
  type ApplicationAuthContext,
} from "../src/application-api.ts";
import {
  ADMIN_JFR_API_PATH,
  CP_JFR_INVOKE_PATH,
  CP_JFR_OPERATION_KEY,
  createAdminJobFromRevisionFacade,
  type AdminJfrRequest,
  type TrustedAdminAuth,
} from "../src/job-from-revision-api.ts";

const SECRET = "a01-real-subject-hmac-secret-1234567890";
const NOW = "2026-10-11T09:30:00.000Z";
const TENANT = "default";
const FOREIGN = "tenant-other";

function rawWorkload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    revision_id: "rev-a01-1",
    idempotency_key: "a01-idem-1",
    compute: { cpu: 2, memory_gib: 4, max_seconds: 1800 },
    execution: {
      command: ["node", "--version"],
      timeout_seconds: 900,
      side_effects: "none",
      env: { CI: "1" },
      workdir: null,
    },
    ...extra,
  };
}

function auth(
  role: "viewer" | "operator" | "admin" = "operator",
  via: "session" | "token" = "session",
  tenant = TENANT,
): TrustedAdminAuth {
  return {
    user: {
      id: 42,
      username: via === "token" ? "token:a01-bot" : "a01-operator",
      role,
      tenant,
    },
    via,
    csrf: via === "session" ? "real-session-csrf" : "",
  };
}

function cpAccepted(request = rawWorkload()) {
  const parsed = parseJobFromRevisionRequest(request);
  if (!parsed.ok) throw new Error("test workload must satisfy C01");
  return {
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    revision_id: parsed.request.revision_id,
    idempotency_key: parsed.request.idempotency_key,
    job_id: "job-a01-accepted",
    fingerprint: jobFromRevisionIntentFingerprint(parsed.request),
    created: true,
    accepted_at: NOW,
  };
}

function req(options: Partial<AdminJfrRequest> = {}): AdminJfrRequest {
  return {
    auth: auth(),
    method: "POST",
    path: ADMIN_JFR_API_PATH,
    body: { ...rawWorkload(), _csrf: "real-session-csrf" },
    query: {},
    csrfVerified: true,
    ...options,
  };
}

function fixture(
  cpResponse: unknown = { ok: true, result: cpAccepted() },
  status = 200,
  options: { channelSecret?: string | null; effectiveTenant?: string; throwFetch?: boolean } = {},
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const transport = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    if (options.throwFetch) throw new Error("private CP hostname or leaked credential");
    return new Response(JSON.stringify(cpResponse), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const facade = createAdminJobFromRevisionFacade({
    effectiveTenant: options.effectiveTenant ?? TENANT,
    controlPlaneUrl: "http://internal-cp:8787/",
    channel: {
      secret: options.channelSecret === undefined ? SECRET : options.channelSecret,
      now: () => NOW,
    },
    fetchImpl: transport,
  });
  return { calls, facade };
}

describe("API002-P2-320 — signer/verifier clock precision", () => {
  it("floors sub-second issued_at so the same trusted CP second is fresh without widening verifier skew", () => {
    const principal = {
      subject: { kind: "user" as const, subject_id: "42", username: "clock-operator" },
      role: "operator" as const,
      tenant: TENANT,
    };
    const assertion = signApplicationAssertion({
      channel: {
        secret: SECRET,
        now: () => "2026-10-11T09:30:00.987Z",
        ttlSeconds: 120,
      },
      principal,
      effectiveTenant: TENANT,
      method: "POST",
      path: CP_JFR_INVOKE_PATH,
      body: JSON.stringify(rawWorkload()),
      operationKey: CP_JFR_OPERATION_KEY,
    });

    expect(assertion.payload.issued_at).toBe("2026-10-11T09:30:00.000Z");
    expect(assertion.payload.expires_at).toBe("2026-10-11T09:32:00.000Z");
    expect(isApplicationAssertionFresh(assertion.payload, "2026-10-11T09:30:00Z")).toBe(true);
    expect(assertion.proof).toBe(applicationAssertionProof(SECRET, assertion.payload, principal.subject));
  });
});

describe("A01 — genuine subject-bound Admin to C02 successor invoke", () => {
  for (const role of ["operator", "admin"] as const) {
    it(`positive session ${role}: C01 strict payload + real signed HMAC, Queued acceptance only`, async () => {
      const { calls, facade } = fixture();
      const response = await facade.handle(req({ auth: auth(role) }));
      expect(response.status).toBe(202);
      expect(response.body.ok).toBe(true);
      if (!response.body.ok) throw new Error("expected admission");
      expect(response.body.result.job_id).toBe("job-a01-accepted");
      expect(response.body.result.created).toBe(true);
      expect(JSON.stringify(response.body)).not.toMatch(/Succeeded|Completed|Running|terminal/i);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("http://internal-cp:8787" + CP_JFR_INVOKE_PATH);
      expect(calls[0]?.init.method).toBe("POST");
      const headers = calls[0]?.init.headers as Record<string, string>;
      expect(headers["authorization"]).toBeUndefined();
      expect(headers["content-type"]).toBe("application/json");
      const envelope = JSON.parse(String(calls[0]?.init.body)) as any;
      expect(envelope.assertion.payload.method).toBe("POST");
      expect(envelope.assertion.payload.path).toBe(CP_JFR_INVOKE_PATH);
      expect(envelope.assertion.payload.operation_key).toBe(CP_JFR_OPERATION_KEY);
      expect(envelope.assertion.payload.tenant).toBe(TENANT);
      expect(envelope.principal.subject.kind).toBe("user");
      expect(envelope.principal.subject.subject_id).toBe("42");
      expect(envelope.request.body).not.toContain("_csrf");
      expect(envelope.assertion.payload.body_sha256).toBe(sha256Hex(envelope.request.body));
      expect(envelope.assertion.proof).toBe(applicationAssertionProof(SECRET, envelope.assertion.payload, envelope.principal.subject));
    });
  }

  it("positive stored Bearer identity has machine subject, no session CSRF required", async () => {
    const { facade, calls } = fixture();
    const response = await facade.handle(req({ auth: auth("operator", "token"), csrfVerified: false, body: rawWorkload() }));
    expect(response.status).toBe(202);
    const envelope = JSON.parse(String(calls[0]?.init.body)) as any;
    expect(envelope.principal.subject).toEqual({ kind: "machine", subject_id: "token:a01-bot", credential_name: "a01-bot" });
    expect(envelope.assertion.proof).toBe(applicationAssertionProof(SECRET, envelope.assertion.payload, envelope.principal.subject));
  });

  const rejects: Array<{ name: string; override: Partial<AdminJfrRequest>; status: number }> = [
    { name: "unauthenticated", override: { auth: null }, status: 401 },
    { name: "viewer", override: { auth: auth("viewer") }, status: 403 },
    { name: "foreign session tenant", override: { auth: auth("admin", "session", FOREIGN) }, status: 403 },
    { name: "foreign bearer tenant", override: { auth: auth("admin", "token", FOREIGN), body: rawWorkload() }, status: 403 },
    { name: "unverified CSRF", override: { csrfVerified: false }, status: 403 },
    { name: "forged CSRF", override: { body: { ...rawWorkload(), _csrf: "forged" } }, status: 403 },
    { name: "foreign tenant query", override: { query: { tenant: FOREIGN } }, status: 403 },
    { name: "same-tenant selector disallowed", override: { query: { tenant: TENANT } }, status: 403 },
    { name: "GET instead of POST", override: { method: "GET" }, status: 400 },
    { name: "wrong URL path", override: { path: "/api/v1/jobs" }, status: 400 },
    { name: "forged tenant body", override: { body: { ...rawWorkload({ tenant: FOREIGN }), _csrf: "real-session-csrf" } }, status: 400 },
    { name: "forged privileged role", override: { body: { ...rawWorkload({ role: "admin" }), _csrf: "real-session-csrf" } }, status: 400 },
    { name: "forged isAdmin", override: { body: { ...rawWorkload({ isAdmin: true }), _csrf: "real-session-csrf" } }, status: 400 },
    { name: "raw OCI digest forbidden", override: { body: { ...rawWorkload({ digest: "sha256:" + "a".repeat(64) }), _csrf: "real-session-csrf" } }, status: 400 },
    { name: "forged runtime image", override: { body: { ...rawWorkload({ image: "evil:v2" }), _csrf: "real-session-csrf" } }, status: 400 },
    { name: "absent persisted revision identity", override: { body: { ...rawWorkload({ revision_id: "" }), _csrf: "real-session-csrf" } }, status: 400 },
    { name: "wrong API version", override: { body: { ...rawWorkload({ api_version: "9999" }), _csrf: "real-session-csrf" } }, status: 400 },
    { name: "unexpected array body", override: { body: [] }, status: 403 },
  ];

  for (const scenario of rejects) {
    it(`denies ${scenario.name} before signing and CP HTTP effects`, async () => {
      const { facade, calls } = fixture();
      const response = await facade.handle(req(scenario.override));
      expect(response.status).toBe(scenario.status);
      expect(response.body.ok).toBe(false);
      expect(calls).toHaveLength(0);
      expect(JSON.stringify(response)).not.toContain(SECRET);
    });
  }

  it("missing assertion secret denies without any HTTP or service-token fallback", async () => {
    const { facade, calls } = fixture(undefined, 200, { channelSecret: null });
    const result = await facade.handle(req());
    expect(result.status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  it("unknown or forged CP successful result is not surfaced as accepted", async () => {
    const forged = cpAccepted();
    const { facade } = fixture({ ok: true, result: { ...forged, fingerprint: "f".repeat(64) } });
    expect((await facade.handle(req())).status).toBe(503);
  });

  it("CP conflict carries only fixed safe error taxonomy, no leaked token", async () => {
    const { facade } = fixture({ ok: false, failure: { code: "conflict", message: "token=SECRET_PRIVATE_VALUE123456" } }, 409);
    const res = await facade.handle(req());
    expect(res.status).toBe(409);
    expect(JSON.stringify(res)).not.toContain("SECRET_PRIVATE");
  });

  it("CP foreign/hidden Revision stays not_visible, never resource-exists oracle", async () => {
    const { facade } = fixture({ ok: false, failure: { code: "not_visible", message: "foreign id 123" } }, 404);
    const res = await facade.handle(req());
    expect(res.status).toBe(404);
    expect(JSON.stringify(res)).not.toContain("foreign id");
  });

  it("unreachable CP is unavailable with no credential error echo", async () => {
    const { facade } = fixture(undefined, 200, { throwFetch: true });
    expect((await facade.handle(req())).status).toBe(503);
  });

  it("invalid or mismatched success JSON is never marked as accepted", async () => {
    const { facade } = fixture({ ok: true, result: { ...cpAccepted(), revision_id: "rev-foreign-123" } });
    expect((await facade.handle(req())).status).toBe(503);
  });

  it("untrusted terminal-status object is rejected by strict C01 result schema", async () => {
    const { facade } = fixture({ ok: true, result: { ...cpAccepted(), job_state: "Succeeded" } });
    expect((await facade.handle(req())).status).toBe(503);
  });
});
