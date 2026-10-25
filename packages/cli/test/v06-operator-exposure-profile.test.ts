import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { resolveV06OperatorBootstrap } from "../src/v06-operator-loopback-env.ts";
import { resolveV06OperatorExposureProfile } from "../src/v06-operator-exposure-profile.ts";

const secret = "operator-access-bridge-secret-with-32chars";
const env = {
  ECF_V06_OPERATOR_LOOPBACK_PORT: "19755",
  ECF_V06_OPERATOR_BEARER_SECRET: secret,
  ECF_V06_APPROVED_TARGET_REF: "cell-private:approved-service",
  ECF_V06_APPROVED_TARGET_IPV4: "10.20.0.15",
  ECF_V06_APPROVED_TARGET_PORT: "18081",
};
const approval = {
  exposure_id: "exposure-a", service_id: "service-a",
  effective_tenant: "tenant-a", deployment_id: "deployment-a",
  visibility: "public", protocol: "https", public_visibility_approved: true,
  policy_revision: "policy-a", approved_cell_ingress_identity: "guard-a",
  private_target_ref: "cell-private:approved-service",
  route_generation: 1, expires_at: "2026-10-18T10:30:00Z", receipt_nonce: "nonce-a",
};
function config() {
  return loadConfig("", {}, {
    deployment: "deployment-a", tenant: "tenant-a",
    v06: { ingress: {
      enabled: true, provider: "operator_proxy",
      publicExposureEnabled: true,
      providerProfileRef: "profile-a",
      approvedCellIngressIdentityRef: "guard-a",
    }},
  }).config;
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "runx-op-profile-"));
  const file = join(dir, "approval.json");
  const profile = {
    approval, publicOrigin: "https://gateway.example.com/",
    approvedEdgeLeaseUntil: "2026-10-18T10:30:00Z",
    explicitPublicConfirmation: true,
  };
  writeFileSync(file, JSON.stringify(profile), { mode: 0o600 });
  const conf = config();
  const bootstrap = resolveV06OperatorBootstrap(conf, env);
  if (bootstrap == null) throw new Error("missing valid ingress bootstrap");
  function read(overrides: Partial<Parameters<typeof resolveV06OperatorExposureProfile>[0]> = {}) {
    return resolveV06OperatorExposureProfile({
      file, config: conf, bootstrap,
      pinned: { effective_tenant: "tenant-a", deployment_id: "deployment-a" },
      now: () => "2026-10-18T10:00:00Z", ...overrides,
    });
  }
  return { dir, file, profile, conf, bootstrap, read, close() {
    rmSync(dir, { recursive: true, force: true });
  } };
}
describe("CJ6 explicit protected operator-only publication profile", () => {
  // PLATFORM GATE (T12, F-I03): the product fail-closed requires POSIX
  // getuid identity and POSIX permission bits (chmod/symlink checks); runs
  // fully in the Linux profile (test:linux), VISIBLE skip here.
  it.skipIf(process.platform !== "linux")("defaults to no publication and only composes explicitly approved public HTTPS", () => {
    const x = fixture();
    try {
      expect(x.read({ file: undefined })).toBeNull();
      const exposed = x.read();
      expect(exposed?.approval).toEqual(approval);
      expect(typeof exposed?.ensureVerifiedOperatorIngress).toBe("function");
    } finally { x.close(); }
  });
  it("refuses foreign tenant/Deployment and missing qualified local Guard", () => {
    const x = fixture();
    try {
      expect(() => x.read({ pinned: {
        effective_tenant: "tenant-b", deployment_id: "deployment-a",
      } })).toThrow();
      expect(() => x.read({ bootstrap: null })).toThrow();
      expect(() => x.read({ config: loadConfig("", {}, {
        ...x.conf, v06: { ...x.conf.v06, ingress: {
          ...x.conf.v06.ingress, publicExposureEnabled: false,
        } },
      }).config })).toThrow();
    } finally { x.close(); }
  });
  // PLATFORM GATE (T12, F-I03): the product fail-closed requires POSIX
  // getuid identity and POSIX permission bits (chmod/symlink checks); runs
  // fully in the Linux profile (test:linux), VISIBLE skip here.
  it.skipIf(process.platform !== "linux")("refuses group/world writable/readable, symlinked approval or unsupported OS identity", () => {
    const x = fixture();
    try {
      chmodSync(x.file, 0o644);
      expect(() => x.read()).toThrow();
      chmodSync(x.file, 0o600);
      const alias = join(x.dir, "unsafe-link.json");
      symlinkSync(x.file, alias);
      expect(() => x.read({ file: alias })).toThrow();
    } finally { x.close(); }
  });
  it("rejects unapproved public policy or foreign private target and never reads it on failure", () => {
    const x = fixture();
    try {
      for (const patch of [
        { approval: { ...approval, visibility: "authenticated" } },
        { approval: { ...approval, public_visibility_approved: false } },
        { approval: { ...approval, private_target_ref: "https://evil.invalid" } },
        { approval: { ...approval, approved_cell_ingress_identity: "another-guard" } },
        { publicOrigin: "http://gateway.example.com/" },
        { approvedEdgeLeaseUntil: "2026-10-18T10:15:00Z" },
        { approvedEdgeLeaseUntil: "2026-10-18T14:00:00Z" },
        { explicitPublicConfirmation: false },
      ]) {
        writeFileSync(x.file, JSON.stringify({ ...x.profile, ...patch }), { mode: 0o600 });
        expect(() => x.read()).toThrow();
      }
    } finally { x.close(); }
  });
});
