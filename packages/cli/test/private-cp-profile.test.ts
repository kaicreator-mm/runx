/**
 * D01 (#276): private CP ingress/deployment profile qualification contract.
 *
 * Leaf-only pure validator: a deployment profile declaration (typed facts, no
 * secret VALUES) is judged QUALIFIED / NOT_QUALIFIED / BLOCKED. Fail-first
 * coverage per the task pack:
 * - qualifying private topology (measured/declared private bind + explicit
 *   ingress/access-policy facts) → QUALIFIED, with the trusted Admin/worker
 *   positive case carried as the later real-host (Q01) oracle;
 * - external anonymous direct CP GET/POST is NEVER assumed denied merely
 *   because an optional adminToken exists or because the CLI defaults to
 *   loopback — explicit ingress/firewall/container-port facts are required;
 * - single active CP/verifier process required (in-memory nonce anti-replay
 *   is per-process and must never pretend to be distributed);
 * - unsafe public profile / missing firewall or container published-port
 *   facts / unknown upstream proxy or service token → NOT_QUALIFIED/BLOCKED
 *   with actionable diagnostics;
 * - probe/summary output is passive and never echoes secret material.
 *
 * No cloud, no external network, no IO: everything here is pure computation.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import {
  classifyListenHost,
  evaluateCpIngressProfile,
  profileFromCliConfig,
  summarizeVerdict,
} from "../src/private-cp-profile.ts";

/** Secret-like marker used to prove diagnostics never echo free-text fields. */
const SECRET_MARKER = "SUPERSECRET-DO-NOT-ECHO-7f3a9b";

/** A fully qualifying loopback profile (the minimal honest dev/private case). */
function qualifyingLoopbackProfile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    deployment: "prod-private",
    listen: { host: "127.0.0.1", port: 8787, provenance: "measured" },
    exposure: "loopback-only",
    ingress: [],
    accessPolicy: {
      adminToken: { present: true, source: "config" },
      serviceTokens: [],
      trustedCallers: [
        { role: "admin", authenticatedVia: "bearer-admin-token" },
        { role: "worker", authenticatedVia: "signed-agent-token" },
      ],
    },
    processes: { controlPlaneInstances: 1, verifierInstances: 1, nonceStore: "in-memory" },
    ...overrides,
  };
}

/** A fully qualifying private-network profile with explicit firewall fact. */
function qualifyingPrivateNetworkProfile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return qualifyingLoopbackProfile({
    listen: { host: "10.0.0.5", port: 8787, provenance: "measured" },
    exposure: "private-network",
    ingress: [
      { kind: "firewall", scope: "sg-private-cp", deniesExternalInbound: true, coveredPorts: [8787] },
    ],
    ...overrides,
  });
}

function codes(verdict: { findings: Array<{ code: string }> }): string[] {
  return verdict.findings.map((f) => f.code);
}

describe("private CP profile qualification (D01 #276)", () => {
  describe("qualifying topologies (positive oracle for Q01)", () => {
    it("measured loopback bind with complete access policy is QUALIFIED", () => {
      const verdict = evaluateCpIngressProfile(qualifyingLoopbackProfile());
      expect(verdict.status).toBe("QUALIFIED");
      expect(verdict.findings.filter((f) => f.severity !== "info")).toEqual([]);
    });

    it("measured private-network bind + explicit external-deny firewall fact is QUALIFIED", () => {
      const verdict = evaluateCpIngressProfile(qualifyingPrivateNetworkProfile());
      expect(verdict.status).toBe("QUALIFIED");
    });

    it("container published-port bound to loopback counts as the ingress deny fact", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          listen: { host: "10.0.0.5", port: 8787, provenance: "operator-declared" },
          ingress: [{ kind: "container-published-port", hostIp: "127.0.0.1", hostPort: 8787 }],
        }),
      );
      expect(verdict.status).toBe("QUALIFIED");
    });

    it("known + authenticating upstream proxy counts as the ingress deny fact", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          ingress: [{ kind: "upstream-proxy", id: "edge-proxy-1", known: true, authenticating: true }],
        }),
      );
      expect(verdict.status).toBe("QUALIFIED");
    });

    it("QUALIFIED verdict carries the trusted Admin/worker positive oracle for the later real-host check", () => {
      const verdict = evaluateCpIngressProfile(qualifyingLoopbackProfile());
      expect(verdict.status).toBe("QUALIFIED");
      expect(verdict.oracle).toBeDefined();
      expect(verdict.oracle?.trustedCallers).toContainEqual({
        role: "admin",
        authenticatedVia: "bearer-admin-token",
      });
      expect(verdict.oracle?.trustedCallers).toContainEqual({
        role: "worker",
        authenticatedVia: "signed-agent-token",
      });
    });

    it("an IPv4-mapped private bind with an explicit external-deny firewall fact is QUALIFIED (normalized as its embedded IPv4)", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          listen: { host: "::ffff:10.0.0.1", port: 8787, provenance: "measured" },
        }),
      );
      expect(verdict.status).toBe("QUALIFIED");
      expect(verdict.findings.filter((f) => f.severity !== "info")).toEqual([]);
    });

    it("evaluation is deterministic and pure (same input → identical verdict, no IO)", () => {
      const a = evaluateCpIngressProfile(qualifyingPrivateNetworkProfile());
      const b = evaluateCpIngressProfile(qualifyingPrivateNetworkProfile());
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    });
  });

  describe("counter-assumptions: no deny is inferred from optional token or default loopback", () => {
    it("optional adminToken alone never implies external denial: private bind without ingress facts is NOT_QUALIFIED", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingLoopbackProfile({
          listen: { host: "192.168.1.10", port: 8787, provenance: "measured" },
          exposure: "private-network",
          ingress: [],
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("INGRESS_FACTS_MISSING");
    });

    it("CLI-default loopback provenance is not evidence of the deployment bind", () => {
      const { config } = loadConfig("", {}, { tenant: "acme" });
      const profile = profileFromCliConfig(config, {
        exposure: "loopback-only",
        processes: { controlPlaneInstances: 1, verifierInstances: 1, nonceStore: "in-memory" },
        accessPolicy: {
          adminToken: { present: true, source: "config" },
          trustedCallers: [{ role: "admin", authenticatedVia: "bearer-admin-token" }],
        },
        // listenProvenance deliberately left at its "cli-config-default" default.
      });
      expect(profile.listen.host).toBe("127.0.0.1");
      const verdict = evaluateCpIngressProfile(profile);
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("LISTEN_PROVENANCE_UNMEASURED");
    });

    it("a firewall fact that explicitly does NOT deny external inbound fails the profile", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          ingress: [
            { kind: "firewall", scope: "sg-open", deniesExternalInbound: false, coveredPorts: [8787] },
          ],
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("INGRESS_DENY_DECLARED_FALSE");
    });

    it("a firewall fact that does not cover the CP port does not qualify the profile", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          ingress: [
            { kind: "firewall", scope: "sg-other-port", deniesExternalInbound: true, coveredPorts: [9999] },
          ],
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("INGRESS_FACTS_MISSING");
    });

    it("container published-port bound to a public host IP does not qualify", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          ingress: [{ kind: "container-published-port", hostIp: "203.0.113.7", hostPort: 8787 }],
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("CONTAINER_PORT_PUBLIC");
    });

    it("adminToken absence disqualifies even a loopback topology", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingLoopbackProfile({
          accessPolicy: {
            adminToken: { present: false },
            serviceTokens: [],
            trustedCallers: [{ role: "admin", authenticatedVia: "bearer-admin-token" }],
          },
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("ADMIN_TOKEN_ABSENT");
    });

    it("adminToken declared present without provenance source disqualifies", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingLoopbackProfile({
          accessPolicy: {
            adminToken: { present: true },
            serviceTokens: [],
            trustedCallers: [{ role: "admin", authenticatedVia: "bearer-admin-token" }],
          },
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("ADMIN_TOKEN_SOURCE_UNDECLARED");
    });

    it("missing trusted-caller declaration disqualifies (Q01 would have no positive oracle)", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingLoopbackProfile({
          accessPolicy: {
            adminToken: { present: true, source: "env" },
            serviceTokens: [],
            trustedCallers: [],
          },
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("TRUSTED_CALLERS_UNDECLARED");
    });
  });

  describe("single active CP/verifier process (in-memory nonce anti-replay)", () => {
    it("two active CP processes with an in-memory nonce store is BLOCKED", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingLoopbackProfile({
          processes: { controlPlaneInstances: 2, verifierInstances: 1, nonceStore: "in-memory" },
        }),
      );
      expect(verdict.status).toBe("BLOCKED");
      expect(codes(verdict)).toContain("SINGLE_INSTANCE_REQUIRED");
    });

    it("two active verifier processes with an in-memory nonce store is BLOCKED", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingLoopbackProfile({
          processes: { controlPlaneInstances: 1, verifierInstances: 3, nonceStore: "in-memory" },
        }),
      );
      expect(verdict.status).toBe("BLOCKED");
      expect(codes(verdict)).toContain("SINGLE_INSTANCE_REQUIRED");
    });

    it("declaring a shared-durable nonce store is unsupported by this CP build", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingLoopbackProfile({
          processes: { controlPlaneInstances: 1, verifierInstances: 1, nonceStore: "shared-durable" },
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("NONCE_SCOPE_UNSUPPORTED");
    });
  });

  describe("fail-closed: unsafe public / unknown facts are blocked, missing facts disqualify", () => {
    it("declared public-internet exposure is BLOCKED regardless of every other fact", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({ exposure: "public-internet" }),
      );
      expect(verdict.status).toBe("BLOCKED");
      expect(codes(verdict)).toContain("EXPOSURE_PUBLIC");
    });

    it("wildcard bind with a loopback-only exposure claim is a BLOCKED contradiction", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingLoopbackProfile({
          listen: { host: "0.0.0.0", port: 8787, provenance: "measured" },
        }),
      );
      expect(verdict.status).toBe("BLOCKED");
      expect(codes(verdict)).toContain("EXPOSURE_CONTRADICTION");
    });

    it("wildcard bind under private-network exposure without ingress facts is NOT_QUALIFIED", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingLoopbackProfile({
          listen: { host: "0.0.0.0", port: 8787, provenance: "measured" },
          exposure: "private-network",
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("INGRESS_FACTS_MISSING");
    });

    it("unknown upstream proxy in front of the CP is BLOCKED even with a firewall fact", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          ingress: [
            { kind: "firewall", scope: "sg-private-cp", deniesExternalInbound: true, coveredPorts: [8787] },
            { kind: "upstream-proxy", id: "mystery-proxy", known: false, authenticating: false },
          ],
        }),
      );
      expect(verdict.status).toBe("BLOCKED");
      expect(codes(verdict)).toContain("UNKNOWN_UPSTREAM_PROXY");
    });

    it("unknown service token is BLOCKED", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingLoopbackProfile({
          accessPolicy: {
            adminToken: { present: true, source: "config" },
            serviceTokens: [{ id: "svc-unknown", known: false }],
            trustedCallers: [{ role: "worker", authenticatedVia: "signed-agent-token" }],
          },
        }),
      );
      expect(verdict.status).toBe("BLOCKED");
      expect(codes(verdict)).toContain("UNKNOWN_SERVICE_TOKEN");
    });

    it("hostname bind cannot be classified from a declaration and is NOT_QUALIFIED", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingLoopbackProfile({
          listen: { host: "cp.internal.example", port: 8787, provenance: "measured" },
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("HOSTNAME_BIND_UNCLASSIFIABLE");
    });

    it("P1: a measured public bind declared as private-network exposure is a fail-closed contradiction (BLOCKED)", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          listen: { host: "203.0.113.10", port: 8787, provenance: "measured" },
        }),
      );
      expect(verdict.status).toBe("BLOCKED");
      expect(codes(verdict)).toContain("EXPOSURE_CONTRADICTION");
      expect(verdict.oracle).toBeUndefined();
    });

    it("P1: a public bind never qualifies even with an external-deny firewall fact", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          listen: { host: "203.0.113.10", port: 8787, provenance: "measured" },
          ingress: [
            { kind: "firewall", scope: "sg-cp", deniesExternalInbound: true, coveredPorts: [8787] },
          ],
        }),
      );
      expect(verdict.status).toBe("BLOCKED");
      expect(codes(verdict)).toContain("EXPOSURE_CONTRADICTION");
      expect(verdict.oracle).toBeUndefined();
    });

    it("P1: an IPv4-mapped public bind fails closed exactly like its embedded IPv4", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          listen: { host: "::ffff:203.0.113.10", port: 8787, provenance: "measured" },
        }),
      );
      expect(verdict.status).toBe("BLOCKED");
      expect(codes(verdict)).toContain("EXPOSURE_CONTRADICTION");
      expect(verdict.oracle).toBeUndefined();
    });

    it("P1: every non-loopback bind requires an external-deny fact (mapped private bind without one is NOT_QUALIFIED)", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          listen: { host: "::ffff:10.0.0.1", port: 8787, provenance: "measured" },
          ingress: [],
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("INGRESS_FACTS_MISSING");
      expect(verdict.oracle).toBeUndefined();
    });

    it("P2-1: a container published-port fact with an unclassifiable hostname hostIp never satisfies the ingress requirement", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          ingress: [{ kind: "container-published-port", hostIp: "docker-host.example.internal", hostPort: 8787 }],
        }),
      );
      expect(verdict.status).toBe("NOT_QUALIFIED");
      expect(codes(verdict)).toContain("CONTAINER_PORT_HOST_UNCLASSIFIABLE");
      expect(verdict.oracle).toBeUndefined();
    });

    it("a container published-port fact bound to an IPv4-mapped private host IP counts as the ingress deny fact", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          ingress: [{ kind: "container-published-port", hostIp: "::ffff:10.0.0.1", hostPort: 8787 }],
        }),
      );
      expect(verdict.status).toBe("QUALIFIED");
    });

    it("malformed / non-object / empty declarations are BLOCKED, never thrown past the caller", () => {
      for (const input of [null, undefined, 42, "profile", {}, { listen: { host: "" } }]) {
        const verdict = evaluateCpIngressProfile(input);
        expect(verdict.status).toBe("BLOCKED");
        expect(codes(verdict)).toContain("PROFILE_MALFORMED");
      }
    });
  });

  describe("listen host classification", () => {
    it("classifies IPv4-mapped IPv6 literals as their embedded IPv4 (safe normalization)", () => {
      expect(classifyListenHost("::ffff:10.0.0.1")).toBe("private");
      expect(classifyListenHost("::ffff:192.168.1.5")).toBe("private");
      expect(classifyListenHost("::ffff:172.16.0.1")).toBe("private");
      expect(classifyListenHost("::ffff:127.0.0.1")).toBe("loopback");
      expect(classifyListenHost("::ffff:0.0.0.0")).toBe("wildcard");
      expect(classifyListenHost("::ffff:203.0.113.10")).toBe("public");
      expect(classifyListenHost("::ffff:999.1.1.1")).toBe("public");
    });

    it("classifies loopback, wildcard, private and hostname binds", () => {
      expect(classifyListenHost("127.0.0.1")).toBe("loopback");
      expect(classifyListenHost("::1")).toBe("loopback");
      expect(classifyListenHost("localhost")).toBe("loopback");
      expect(classifyListenHost("0.0.0.0")).toBe("wildcard");
      expect(classifyListenHost("::")).toBe("wildcard");
      expect(classifyListenHost("10.1.2.3")).toBe("private");
      expect(classifyListenHost("192.168.0.2")).toBe("private");
      expect(classifyListenHost("172.16.0.1")).toBe("private");
      expect(classifyListenHost("172.31.255.1")).toBe("private");
      expect(classifyListenHost("169.254.1.1")).toBe("private");
      expect(classifyListenHost("fe80::1")).toBe("private");
      expect(classifyListenHost("fd00::5")).toBe("private");
      expect(classifyListenHost("cp.internal.example")).toBe("hostname");
      expect(classifyListenHost("203.0.113.7")).toBe("public");
    });
  });

  describe("profileFromCliConfig (read-only use of the T01 CLI config)", () => {
    it("derives listen/adminToken/deployment facts from a parsed CLI config", () => {
      const { config } = loadConfig("", {}, { tenant: "acme", adminToken: "tok", deployment: "prod" });
      const profile = profileFromCliConfig(config, {
        exposure: "loopback-only",
        processes: { controlPlaneInstances: 1, verifierInstances: 1, nonceStore: "in-memory" },
        accessPolicy: {
          trustedCallers: [{ role: "admin", authenticatedVia: "bearer-admin-token" }],
        },
      });
      expect(profile.deployment).toBe("prod");
      expect(profile.listen).toEqual({
        host: "127.0.0.1",
        port: 8787,
        provenance: "cli-config-default",
      });
      expect(profile.accessPolicy.adminToken).toEqual({ present: true, source: "config" });
      // The profile parses and evaluates end-to-end.
      expect(evaluateCpIngressProfile(profile).status).toBe("NOT_QUALIFIED");
    });

    it("CLI config without adminToken yields an absent adminToken fact", () => {
      const { config } = loadConfig("", {}, {});
      const profile = profileFromCliConfig(config, {
        exposure: "loopback-only",
        processes: { controlPlaneInstances: 1, verifierInstances: 1, nonceStore: "in-memory" },
        accessPolicy: {
          trustedCallers: [{ role: "admin", authenticatedVia: "bearer-admin-token" }],
        },
      });
      expect(profile.accessPolicy.adminToken).toEqual({ present: false });
    });
  });

  describe("probe/summary output safety", () => {
    it("summaries and verdict JSON never echo operator free-text fields (secrets stay out)", () => {
      const verdict = evaluateCpIngressProfile(
        qualifyingPrivateNetworkProfile({
          ingress: [
            {
              kind: "firewall",
              scope: `sg-x ${SECRET_MARKER}`,
              deniesExternalInbound: false,
              coveredPorts: [8787],
            },
          ],
          accessPolicy: {
            adminToken: { present: true, source: "config" },
            serviceTokens: [{ id: SECRET_MARKER, known: false }],
            trustedCallers: [{ role: "admin", authenticatedVia: "bearer-admin-token" }],
          },
        }),
      );
      const summary = summarizeVerdict(verdict);
      expect(summary).not.toContain(SECRET_MARKER);
      expect(JSON.stringify(verdict)).not.toContain(SECRET_MARKER);
      // The summary still names the status and every finding code (actionable).
      expect(summary).toContain("BLOCKED");
      expect(summary).toContain("UNKNOWN_SERVICE_TOKEN");
      expect(summary).toContain("INGRESS_DENY_DECLARED_FALSE");
    });

    it("summary is deterministic multiline text naming the deployment concern", () => {
      const verdict = evaluateCpIngressProfile(qualifyingLoopbackProfile());
      const summary = summarizeVerdict(verdict);
      expect(summary).toContain("QUALIFIED");
      expect(summary).toContain("cp-ingress");
      expect(summary.split("\n").length).toBeGreaterThan(1);
      expect(summarizeVerdict(evaluateCpIngressProfile(qualifyingLoopbackProfile()))).toBe(summary);
    });
  });
});
