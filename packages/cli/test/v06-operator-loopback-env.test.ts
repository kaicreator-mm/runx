import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { resolveV06OperatorBootstrap } from "../src/v06-operator-loopback-env.ts";

const SECRET = "operator-only-secret-with-32-plus-chars-123";
const FULL = {
  ECF_V06_OPERATOR_LOOPBACK_PORT: "19876",
  ECF_V06_OPERATOR_BEARER_SECRET: SECRET,
  ECF_V06_APPROVED_TARGET_REF: "cell-private:app-approved",
  ECF_V06_APPROVED_TARGET_IPV4: "127.0.0.1",
  ECF_V06_APPROVED_TARGET_PORT: "18081",
};
function conf(ingress: Record<string, unknown> = {}) {
  return loadConfig("", {}, {
    v06: {
      ingress: {
        enabled: true, provider: "operator_proxy",
        providerProfileRef: "approved-operator-one",
        approvedCellIngressIdentityRef: "cell-guard-one",
        ...ingress,
      },
    },
  }).config;
}
describe("CJ7 operator-only CLI environment bootstrap", () => {
  it("does not enable ingress without any operator secret/target env", () => {
    expect(resolveV06OperatorBootstrap(conf(), {})).toBeNull();
  });
  it("requires complete opt-in and configured operator_proxy capability", () => {
    for (const config of [
      conf({ enabled: false }),
      conf({ provider: "cloudflare" }),
    ]) {
      expect(() => resolveV06OperatorBootstrap(config, FULL)).toThrow();
    }
    expect(() => resolveV06OperatorBootstrap(conf(), {
      ECF_V06_OPERATOR_LOOPBACK_PORT: "19876",
    })).toThrow("complete trusted env");
  });
  it("never permits public bind, unapproved backend ref or weak secret", async () => {
    for (const overrides of [
      { ECF_V06_OPERATOR_LOOPBACK_PORT: "0" },
      { ECF_V06_OPERATOR_LOOPBACK_PORT: "65536" },
      { ECF_V06_OPERATOR_LOOPBACK_PORT: "-1" },
      { ECF_V06_OPERATOR_BEARER_SECRET: "weak" },
      { ECF_V06_APPROVED_TARGET_REF: "https://evil.invalid" },
      { ECF_V06_APPROVED_TARGET_REF: "cell-private:bad/../../path" },
      { ECF_V06_APPROVED_TARGET_IPV4: "8.8.8.8" },
      { ECF_V06_APPROVED_TARGET_IPV4: "::1" },
      { ECF_V06_APPROVED_TARGET_IPV4: "localhost" },
      { ECF_V06_APPROVED_TARGET_PORT: "70000" },
    ]) {
      expect(() => resolveV06OperatorBootstrap(conf(), { ...FULL, ...overrides }))
        .toThrow("invalid operator");
    }
  });
  it("permits exactly one operator-approved private ref and does not echo secret", async () => {
    const value = resolveV06OperatorBootstrap(conf(), FULL);
    if (value == null) throw new Error("expected qualified operator bootstrap");
    expect(value.port).toBe(19876);
    expect(value.binding.operator_bearer_secret).toBe(SECRET);
    expect(await value.binding.resolveApprovedPrivateTarget("cell-private:app-approved"))
      .toEqual({ address: "127.0.0.1", port: 18081 });
    expect(await value.binding.resolveApprovedPrivateTarget("cell-private:foreign"))
      .toBeNull();
    expect(JSON.stringify({ port: value.port })).not.toContain(SECRET);
  });
});
