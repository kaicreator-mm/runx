import { describe, expect, it } from "vitest";
import { CliConfigSchema } from "../src/config.ts";
import { buildV06AdminProjection, v06LiveEvidence, v06LiveTenant } from "../src/v06-admin-projection.ts";

const operatorIngress = {
  enabled: true, provider: "operator_proxy", providerProfileRef: "op-edge-01",
  approvedCellIngressIdentityRef: "guard-a", publicExposureEnabled: false,
};
function config(extra: Record<string, unknown> = {}) {
  return CliConfigSchema.parse({
    deployment: "prod-sg",
    v06: {
      workspace: { enabled: true, profileRef: "workspace-profile-01" },
      ingress: operatorIngress,
    },
    ...extra,
  });
}
function system(opts: {
  tenant?: string | null;
  address?: unknown;
  guard?: boolean;
}) {
  return {
    cp: {
      config: { effectiveTenant: opts.tenant ?? null },
      v06OperatorIngress: opts.address === undefined ? null : { address: () => opts.address },
      v06IngressGuard: opts.guard === false ? null : {},
    },
  } as never;
}

describe("Admin /v06 live projection", () => {
  it("prefers the running CP tenant, falls back to the configured tenant, never guesses", () => {
    expect(v06LiveTenant(config({ tenant: "tenant-cfg" }), "/etc/ecf.json", system({ tenant: "tenant-live" })))
      .toBe("tenant-live");
    expect(v06LiveTenant(config({ tenant: "tenant-cfg" }), "/etc/ecf.json", null)).toBe("tenant-cfg");
    // Configured deployment without explicit tenant is unresolved, not the deployment id.
    expect(v06LiveTenant(config(), "/etc/ecf.json", null)).toBe("UNRESOLVED");
  });

  it("reports loopback ingress health from the in-process CP without upgrading qualification", () => {
    const listening = v06LiveEvidence(config(), system({ address: { address: "127.0.0.1", port: 8443 } }));
    expect(listening.ingress).toEqual({
      qualification: "BLOCKED_MISSING_EVIDENCE", health: "HEALTHY", evidenceRef: "live:operator-loopback",
    });
    expect(v06LiveEvidence(config(), system({ address: null })).ingress?.health).toBe("UNAVAILABLE");
    expect(v06LiveEvidence(config(), system({})).ingress?.health).toBe("UNAVAILABLE");
    expect(v06LiveEvidence(config(), system({ address: { address: "127.0.0.1", port: 8443 }, guard: false }))
      .ingress?.health).toBe("UNAVAILABLE");
    // No in-process CP (admin against a remote CP): nothing observed, stays UNKNOWN.
    expect(v06LiveEvidence(config(), null)).toEqual({});
    expect(v06LiveEvidence(config(), system({ address: { address: "0.0.0.0", port: 8443 } })).ingress?.health)
      .toBe("UNAVAILABLE");
  });

  it("is recomputed per call and never claims QUALIFIED", () => {
    const sys = { cp: { config: { effectiveTenant: "tenant-a" }, v06OperatorIngress: null, v06IngressGuard: {} } };
    const before = buildV06AdminProjection({ config: config(), configSource: "/etc/ecf.json", system: sys as never });
    expect(before.effective_tenant).toBe("tenant-a");
    // The production standalone Admin has no running in-process CP: passing
    // null must keep remote health UNKNOWN rather than falsely UNAVAILABLE.
    const remote = buildV06AdminProjection({
      config: config({ tenant: "configured-tenant" }), configSource: "/etc/ecf.json", system: null,
    });
    expect(remote.effective_tenant).toBe("configured-tenant");
    expect(remote.capabilities.find((c) => c.label === "ingress")?.health).toBe("UNKNOWN");
    expect(before.capabilities.find((c) => c.label === "ingress")?.health).toBe("UNAVAILABLE");

    (sys.cp as Record<string, unknown>).v06OperatorIngress = { address: () => ({ address: "127.0.0.1", port: 9000 }) };
    const after = buildV06AdminProjection({ config: config(), configSource: "/etc/ecf.json", system: sys as never });
    const ingress = after.capabilities.find((c) => c.label === "ingress");
    expect(ingress).toMatchObject({ health: "HEALTHY", qualification: "BLOCKED_MISSING_EVIDENCE" });
    expect(after.capabilities.find((c) => c.label === "workspace_nfs")?.health).toBe("UNKNOWN");
    expect(after.capabilities.some((c) => c.qualification === "QUALIFIED")).toBe(false);
  });
});
