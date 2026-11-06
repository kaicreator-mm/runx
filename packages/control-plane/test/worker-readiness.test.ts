import { describe, expect, it } from "vitest";
import { CellProfileSchema, buildWorkerLaunchPlan } from "@ecf/contracts";
import { assertNoCallerWorkerReadinessOverride, workerReadinessEnvFromPlan } from "../src/worker-readiness.ts";

const image = `registry.internal/ecf/node-agent@sha256:${"a".repeat(64)}`;

function profile(proxies: Array<Record<string, unknown>>) {
  return CellProfileSchema.parse({
    cellId: "cell-readiness",
    provider: "aliyun",
    topology: {
      region: "cn-home",
      zone: "cn-home-a",
      vpcId: "vpc-readiness",
      vSwitchId: "vsw-readiness",
      securityGroupId: "sg-readiness",
      egressClass: "registries",
      publicIp: false,
    },
    workers: { imageRef: image },
    runtime: {
      grpcEndpoint: "cp.cell.internal:8787",
      agentImageRef: image,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
    proxies,
  });
}

const httpProxy = {
  id: "proxy-http",
  purpose: "http",
  listenHost: "10.12.1.7",
  listenPort: 3128,
  workerProxyUrl: "http://10.12.1.7:3128/",
  allowedCidrs: ["10.12.0.0/16"],
  readiness: { path: "/health", intervalSeconds: 3 },
};
const httpsProxy = {
  id: "proxy-https",
  purpose: "https",
  listenHost: "10.12.1.8",
  listenPort: 3129,
  workerProxyUrl: "http://10.12.1.8:3129/",
  allowedCidrs: ["10.12.0.0/16"],
  readiness: { path: "/health", intervalSeconds: 3 },
};

describe("workerReadinessEnvFromPlan", () => {
  it("derives immutable proxy and Cell identity only from the lease-bound plan", () => {
    const plan = buildWorkerLaunchPlan({ profile: profile([httpProxy, httpsProxy]), leaseId: "lease-ready-1" });
    const env = workerReadinessEnvFromPlan({ plan, leaseId: "lease-ready-1" });

    expect(env.HTTP_PROXY).toBe("http://10.12.1.7:3128/");
    expect(env.HTTPS_PROXY).toBe("http://10.12.1.8:3129/");
    expect(env.ECF_CELL_ID).toBe("cell-readiness");
    expect(env.ECF_CELL_CONFIG_REVISION).toBe(plan.configRevision);
    expect(env.ECF_CELL_PROXY_HTTPS_URL).toBe(env.HTTPS_PROXY);
    expect(env.https_proxy).toBe(env.HTTPS_PROXY);
    expect(env.ALL_PROXY).toBe(env.HTTPS_PROXY);
    expect(env.all_proxy).toBe(env.HTTPS_PROXY);
    expect(env.NO_PROXY).toBe("");
    expect(env.no_proxy).toBe("");
    expect(env.ECF_WORKER_READINESS_ENABLED).toBe("1");
    expect(env.ECF_WORKER_READINESS_TIMEOUT_MS).toBe("5000");
    expect(env.ECF_WORKER_READINESS_BACKOFF_BASE_MS).toBe("1000");
    expect(env.ECF_WORKER_READINESS_BACKOFF_MAX_MS).toBe("30000");
    expect(Object.isFrozen(env)).toBe(true);
    expect(Object.keys(env)).not.toContain("ECF_AGENT_SECRET");
  });

  it("fails closed for a Cell-bound plan without the required HTTPS proxy endpoint", () => {
    const plan = buildWorkerLaunchPlan({ profile: profile([]), leaseId: "lease-no-proxy" });
    expect(() => workerReadinessEnvFromPlan({ plan, leaseId: "lease-no-proxy" }))
      .toThrow(/must include an HTTPS proxy endpoint/i);
  });

  it("clears caller HTTP proxy variables when the trusted Cell plan has no HTTP proxy", () => {
    const plan = buildWorkerLaunchPlan({ profile: profile([httpsProxy]), leaseId: "lease-https-only" });
    const env = workerReadinessEnvFromPlan({ plan, leaseId: "lease-https-only" });
    expect(env.HTTP_PROXY).toBe("");
    expect(env.http_proxy).toBe("");
    expect(env.HTTPS_PROXY).toBe(httpsProxy.workerProxyUrl);
    expect(env.https_proxy).toBe(httpsProxy.workerProxyUrl);
  });

  it("rejects a plan bound to another lease", () => {
    const plan = buildWorkerLaunchPlan({ profile: profile([httpProxy, httpsProxy]), leaseId: "lease-a" });
    expect(() => workerReadinessEnvFromPlan({ plan, leaseId: "lease-b" })).toThrow(/lease identity/i);
  });

  it("rejects a tampered plan digest", () => {
    const plan = buildWorkerLaunchPlan({ profile: profile([httpProxy, httpsProxy]), leaseId: "lease-digest" });
    const tampered = { ...plan, cellId: "attacker-cell" };
    expect(() => workerReadinessEnvFromPlan({ plan: tampered, leaseId: "lease-digest" })).toThrow(/digest/i);
  });

  it("fails closed when a proxy-enabled plan has no HTTPS endpoint", () => {
    const plan = buildWorkerLaunchPlan({ profile: profile([httpProxy]), leaseId: "lease-http-only" });
    expect(() => workerReadinessEnvFromPlan({ plan, leaseId: "lease-http-only" })).toThrow(/HTTPS proxy endpoint/i);
  });

  it("bounds readiness timeout and circuit backoff settings", () => {
    const plan = buildWorkerLaunchPlan({ profile: profile([httpProxy, httpsProxy]), leaseId: "lease-bounds" });
    expect(() => workerReadinessEnvFromPlan({ plan, leaseId: "lease-bounds", timeoutMs: 99 })).toThrow(/timeout/i);
    expect(() => workerReadinessEnvFromPlan({ plan, leaseId: "lease-bounds", backoffBaseMs: 0 })).toThrow(/backoff base/i);
    expect(() => workerReadinessEnvFromPlan({ plan, leaseId: "lease-bounds", backoffBaseMs: 2_000, backoffMaxMs: 1_000 })).toThrow(/backoff max/i);
  });

  it("rejects caller proxy and Cell identity overrides only when a trusted proxy plan is active", () => {
    const plan = buildWorkerLaunchPlan({ profile: profile([httpProxy, httpsProxy]), leaseId: "lease-override" });
    const trusted = workerReadinessEnvFromPlan({ plan, leaseId: "lease-override" });
    // Proxy variables are overridden by the trusted plan (including lower-case
    // and NO_PROXY bypass forms); only Cell identity/readiness metadata is rejected.
    expect(() => assertNoCallerWorkerReadinessOverride({ https_proxy: "http://attacker:3128/" }, trusted)).not.toThrow();
    expect(() => assertNoCallerWorkerReadinessOverride({ NO_PROXY: "cp.internal" }, trusted)).not.toThrow();
    expect(() => assertNoCallerWorkerReadinessOverride({ ECF_CELL_ID: "attacker-cell" }, trusted))
      .toThrow(/reserved by the trusted Cell worker-readiness plan/i);
    for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"]) {
      expect(() => assertNoCallerWorkerReadinessOverride({ [key]: "caller-selected-endpoint" }, trusted))
        .toThrow(/reserved by the trusted Cell worker-readiness plan/i);
    }
    expect(() => assertNoCallerWorkerReadinessOverride({ HTTPS_PROXY: "http://legacy:3128/" }, {})).not.toThrow();
  });

});