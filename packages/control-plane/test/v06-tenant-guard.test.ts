import { describe, expect, it } from "vitest";
import {
  APPLICATION_ASSERTION_TTL_SECONDS,
  applicationAssertionProof,
  createApplicationGateway,
  createHmacApplicationAssertionVerifier,
  matchApplicationRoute,
} from "../src/application-gateway.ts";
import { createV06TenantGuard, V06TenantGuardError } from "../src/v06-tenant-guard.ts";

const SECRET = "v06-t01-independent-signed-assertion-secret-0123456789";
const NOW = "2026-10-12T08:00:00Z";
let nonce = 0;

function signedInvoke(tenant: string, body?: string) {
  nonce += 1;
  const method = body == null ? "GET" as const : "POST" as const;
  const path = body == null ? "/api/v1/environments" : "/api/v1/builds";
  const payload = {
    method, path, tenant, role: "admin" as const,
    body_sha256: ((): string => {
      // The API002 bound input uses the actual exact raw-body fingerprint.
      return sha256Hex(body ?? "");
    })(),
    issued_at: NOW,
    expires_at: new Date(Date.parse(NOW) + APPLICATION_ASSERTION_TTL_SECONDS * 1000).toISOString(),
    nonce: `v06-nonce-${nonce}`,
    operation_key: matchApplicationRoute(method, path)?.operationKey ?? "unknown:route",
  };
  return {
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(SECRET, payload) },
    principal: { tenant, role: "admin" as const },
    request: { method, path, ...(body == null ? {} : { body }) },
  };
}
import { sha256Hex } from "@ecf/contracts";

function fixture(domain?: { tenant: string | null; deployment_id: string }) {
  const effects = { list: 0 };
  const fake = {
    list: () => {
      effects.list += 1;
      return [];
    },
  };
  const gateway = createApplicationGateway({
    verifier: createHmacApplicationAssertionVerifier({ secret: SECRET, now: () => NOW }),
    environments: fake,
    store: {} as object,
    revisions: {} as object,
    ...(domain === undefined ? {} : { v06DeploymentDomain: domain }),
    now: () => NOW,
  } as unknown as Parameters<typeof createApplicationGateway>[0]);
  return { gateway, effects };
}

describe("T01 immutable v0.6 CP deployment tenant admission", () => {
  it("rejects signed foreign admin tenant before any Store/domain effect", async () => {
    const { gateway, effects } = fixture({ tenant: "tenant-deploy", deployment_id: "cell-deploy-1" });
    const result = await gateway.handle(signedInvoke("tenant-foreign"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("forbidden");
    expect(effects.list).toBe(0);
  });

  it("denies missing configured deployment pin before effects", async () => {
    const { gateway, effects } = fixture({ tenant: null, deployment_id: "cell-deploy-1" });
    const result = await gateway.handle(signedInvoke("tenant-deploy"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("unavailable");
    expect(effects.list).toBe(0);
  });

  it("accepts matching verified principal and pinned effective tenant", async () => {
    const { gateway, effects } = fixture({ tenant: "tenant-deploy", deployment_id: "cell-deploy-1" });
    const result = await gateway.handle(signedInvoke("tenant-deploy"));
    expect(result.ok).toBe(true);
    expect(effects.list).toBe(1);
  });

  it("rejects HMAC-valid foreign nested tenant selection at actual CP gateway before Store effects", async () => {
    const { gateway, effects } = fixture({ tenant: "tenant-deploy", deployment_id: "cell-deploy-1" });
    const envelope = signedInvoke("tenant-deploy", JSON.stringify({
      build: { source: { tenant: "tenant-foreign" } },
      idempotency_key: "idempo-t01",
    }));
    const result = await gateway.handle(envelope);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("forbidden");
    expect(effects.list).toBe(0);
  });

  it("rejects malformed untrusted body tenant fields even when the HMAC is valid", async () => {
    const { gateway, effects } = fixture({ tenant: "tenant-deploy", deployment_id: "cell-deploy-1" });
    const result = await gateway.handle(signedInvoke("tenant-deploy", JSON.stringify({
      tenant: { forged: true }, idempotency_key: "idempo-t01-2",
    })));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("forbidden");
    expect(effects.list).toBe(0);
  });

  it("pins primitives against mutation and denies conflicting historical tenant selectors", () => {
    const config = { tenant: "tenant-deploy", deployment_id: "cell-deploy-1" };
    const guard = createV06TenantGuard(config);
    config.tenant = "tenant-foreign";
    expect(guard({
      authenticated_principal_tenant: "tenant-deploy",
      signed_assertion_tenant: "tenant-deploy",
    })).toEqual({ deployment_id: "cell-deploy-1", effective_tenant: "tenant-deploy" });
    expect(() => guard({
      authenticated_principal_tenant: "tenant-deploy",
      signed_assertion_tenant: "tenant-deploy",
      requested_tenant: "tenant-foreign",
    })).toThrow(V06TenantGuardError);
  });

  it("rejects unconfigured or malformed deployment security identity", () => {
    expect(() => createV06TenantGuard({ tenant: "tenant", deployment_id: " bad " }))
      .toThrow(V06TenantGuardError);
    const guard = createV06TenantGuard({ tenant: "tenant", deployment_id: "cell-1" });
    expect(() => guard({
      authenticated_principal_tenant: "tenant",
      signed_assertion_tenant: "foreign",
    })).toThrow(V06TenantGuardError);
  });

  it("keeps the v0.5.1 legacy gateway unchanged unless composed in v0.6 mode", async () => {
    const { gateway, effects } = fixture();
    const result = await gateway.handle(signedInvoke("tenant-legacy"));
    expect(result.ok).toBe(true);
    expect(effects.list).toBe(1);
  });
});
