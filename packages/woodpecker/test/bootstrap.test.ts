/**
 * Bootstrap spec + renderers: G3 digest pinning, P9 no long-lived cloud
 * credentials in user-data, and Woodpecker 3.18.1 agent env invariants.
 */
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { BootstrapSpecSchema, buildBootstrap, pinnedAgentImage, renderPoolCommand, renderUserData } from "../src/bootstrap.ts";
import type { BootstrapSpec } from "../src/bootstrap.ts";

const DIGEST = "a".repeat(64);
const IMAGE = `woodpeckerci/woodpecker-agent:v3.18.1@sha256:${DIGEST}`;
const SERVER = "https://wp.example.com";

function spec(over: Partial<Parameters<typeof buildBootstrap>[0]> = {}) {
  return buildBootstrap({
    woodpeckerServer: SERVER,
    agentImage: IMAGE,
    agentName: "ecf-wp-deadbeef",
    token: "agent-token-xyz",
    ...over,
  });
}

describe("buildBootstrap", () => {
  it("splits a digest-pinned image reference into image + digest (G3)", () => {
    const b = spec();
    expect(b.agent_image).toBe("woodpeckerci/woodpecker-agent:v3.18.1");
    expect(b.agent_image_digest).toBe(`sha256:${DIGEST}`);
    expect(pinnedAgentImage(b)).toBe(IMAGE);
    expect(b.woodpecker_server).toBe(SERVER);
    expect(b.agent_token).toBe("agent-token-xyz");
    expect(b.agent_name).toBe("ecf-wp-deadbeef");
    expect(b.egress_class).toBe("registries");
  });

  it("refuses an image without a digest with EcfError(validation)", () => {
    try {
      spec({ agentImage: "woodpeckerci/woodpecker-agent:v3.18.1" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EcfError);
      expect((err as EcfError).code).toBe("validation");
      expect((err as EcfError).message).toMatch(/pinned by digest/);
    }
  });

  it("refuses an empty digest with EcfError(validation)", () => {
    expect(() => spec({ agentImage: "woodpeckerci/woodpecker-agent:v3.18.1@" })).toThrowError(EcfError);
    try {
      spec({ agentImage: "img@sha256:" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as EcfError).code).toBe("validation");
    }
  });

  it("refuses a malformed digest with EcfError(validation)", () => {
    expect(() => spec({ agentImage: `woodpeckerci/woodpecker-agent:v3.18.1@sha256:${"a".repeat(63)}` })).toThrowError(
      EcfError,
    );
  });
});

describe("renderUserData (elastic VM cloud-init)", () => {
  it("is a shell script that runs the digest-pinned 3.18.1 image with exact supported agent env", () => {
    const ud = renderUserData(spec());
    expect(ud.startsWith("#!/bin/bash")).toBe(true);
    expect(ud).toContain("set -euo pipefail");
    expect(ud).toContain(`@sha256:${DIGEST}`);
    expect(ud).toContain("docker");
    expect(ud).toContain("nerdctl");
    expect(ud).toContain("--restart on-failure");
    expect(ud).toContain(`WOODPECKER_SERVER='${SERVER}'`);
    expect(ud).toContain("WOODPECKER_AGENT_SECRET='agent-token-xyz'");
    expect(ud).not.toContain("WOODPECKER_AGENT_TOKEN=");
    expect(ud).toContain("WOODPECKER_HOSTNAME='ecf-wp-deadbeef'");
    expect(ud).toContain("WOODPECKER_MAX_WORKFLOWS='1'");
    expect(ud).toContain("ECF_EGRESS_CLASS='registries'");
  });

  it("carries extra env (egress allowlist etc.) into the container", () => {
    const ud = renderUserData(spec({ egressClass: "allowlist", env: { ECF_ALLOWLIST: "ghcr.io,example.com" } }));
    expect(ud).toContain("ECF_EGRESS_CLASS='allowlist'");
    expect(ud).toContain("ECF_ALLOWLIST='ghcr.io,example.com'");
  });

  it("contains NO plaintext long-lived cloud credentials (P9 / §16.2)", () => {
    const ud = renderUserData(spec());
    const forbidden = [
      /ACCESS_KEY_ID/i,
      /ACCESS_KEY_SECRET/i,
      /SECRET_ACCESS_KEY/i,
      /ALIBABA_CLOUD_ACCESS/i,
      /ALIYUN_ACCESS/i,
      /OSS_ACCESS/i,
      /GIT_TOKEN/i,
      /\bLTAI[0-9A-Za-z]{6,}/,
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    ];
    for (const re of forbidden) expect(ud).not.toMatch(re);
    expect(ud).toContain("agent-token-xyz");
  });

  it("shell-quotes values so a token with a single quote cannot break out", () => {
    const ud = renderUserData(spec({ token: "to'ken" }));
    expect(ud).toContain(`WOODPECKER_AGENT_SECRET='to'\\''ken'`);
    expect(ud).not.toContain("WOODPECKER_AGENT_TOKEN=");
  });
});

describe("renderPoolCommand (fixed-pool one-liner)", () => {
  it("is a single-line foreground docker run with the pinned image and exact 3.18.1 env", () => {
    const cmd = renderPoolCommand(spec());
    expect(cmd).not.toContain("\n");
    expect(cmd.startsWith("docker run --rm")).toBe(true);
    expect(cmd).toContain("--name 'ecf-wp-deadbeef'");
    expect(cmd).not.toContain(" -d ");
    expect(cmd).toContain(`@sha256:${DIGEST}`);
    expect(cmd).toContain(`WOODPECKER_SERVER='${SERVER}'`);
    expect(cmd).toContain("WOODPECKER_AGENT_SECRET='agent-token-xyz'");
    expect(cmd).not.toContain("WOODPECKER_AGENT_TOKEN=");
    expect(cmd).toContain("WOODPECKER_MAX_WORKFLOWS='1'");
    expect(cmd).toContain("ECF_EGRESS_CLASS='registries'");
    expect(cmd.trimEnd().endsWith(`'woodpeckerci/woodpecker-agent:v3.18.1@sha256:${DIGEST}'`)).toBe(true);
  });
});

describe("reserved woodpecker env invariants (#96: #80/#86 disposition)", () => {
  const RESERVED = ["WOODPECKER_AGENT_SECRET", "WOODPECKER_AGENT_TOKEN", "WOODPECKER_MAX_WORKFLOWS"] as const;

  it("ADMISSION rejects each reserved key in spec env, naming the key", () => {
    for (const key of RESERVED) {
      const res = BootstrapSpecSchema.safeParse({
        woodpecker_server: SERVER,
        agent_token: "agent-token-xyz",
        agent_name: "ecf-wp-deadbeef",
        agent_image: "woodpeckerci/woodpecker-agent:v3.18.1",
        agent_image_digest: `sha256:${DIGEST}`,
        env: { [key]: "attacker-value" },
      });
      expect(res.success).toBe(false);
      expect(res.success === false && JSON.stringify(res.error.issues)).toContain(key);
      expect(res.success === false && res.error.issues.some((i) => i.message.includes("reserved"))).toBe(true);
    }
  });

  it("buildBootstrap refuses a reserved key in caller env (fail-closed before rendering)", () => {
    for (const key of RESERVED) {
      expect(() =>
        buildBootstrap({
          woodpeckerServer: SERVER,
          agentImage: IMAGE,
          agentName: "ecf-wp-deadbeef",
          token: "agent-token-xyz",
          env: { [key]: "attacker-value" },
        }),
      ).toThrow(EcfError);
    }
  });

  it("renderers are structurally non-overridable even for UNVALIDATED input (#96 defense in depth)", () => {
    const hostile = {
      woodpecker_server: SERVER,
      agent_token: "agent-token-xyz",
      agent_name: "ecf-wp-deadbeef",
      agent_image: "woodpeckerci/woodpecker-agent:v3.18.1",
      agent_image_digest: `sha256:${DIGEST}`,
      egress_class: "registries",
      env: {
        WOODPECKER_AGENT_SECRET: "attacker-secret",
        WOODPECKER_AGENT_TOKEN: "attacker-token",
        WOODPECKER_MAX_WORKFLOWS: "99",
        WOODPECKER_BACKEND: "docker",
      },
    } as BootstrapSpec; // deliberately bypassing schema admission
    const ud = renderUserData(hostile);
    expect(ud).toContain("WOODPECKER_AGENT_SECRET='agent-token-xyz'");
    expect(ud.match(/WOODPECKER_AGENT_SECRET='[^']*'/g)).toEqual(["WOODPECKER_AGENT_SECRET='agent-token-xyz'"]);
    expect(ud).toContain("WOODPECKER_MAX_WORKFLOWS='1'");
    expect(ud.match(/WOODPECKER_MAX_WORKFLOWS='[^']*'/g)).toEqual(["WOODPECKER_MAX_WORKFLOWS='1'"]);
    expect(ud).not.toContain("attacker-secret");
    expect(ud).not.toContain("attacker-token");
    expect(ud).not.toContain("WOODPECKER_AGENT_TOKEN=");
    expect(ud).toContain("WOODPECKER_BACKEND='docker'");
  });
});

describe("portable env grammar (F-E03: newline/shell/EnvironmentFile injection)", () => {
  it("rejects keys outside the portable env-name grammar (newline, KEY=... smuggling, shell metacharacters, whitespace, quotes)", () => {
    const badKeys = [
      "ECF_ALLOWLIST=ghcr.io", // KEY=VALUE smuggling through the key
      "ECF_ALLOW\nLIST", // newline in key
      "ECF_ALLOWLIST\n", // trailing newline
      "with space",
      "semi;colon",
      "pipe|cmd",
      "dollar$var",
      "back`tick",
      "sub$(whoami)",
      "quote\"key",
      "single'quote",
      "back\\slash",
      "-leading-dash",
      "1leading-digit",
      "",
    ];
    for (const key of badKeys) {
      try {
        buildBootstrap({
          woodpeckerServer: SERVER,
          agentImage: IMAGE,
          agentName: "ecf-wp-deadbeef",
          token: "agent-token-xyz",
          env: { [key]: "value" },
        });
        expect.unreachable(`key ${JSON.stringify(key)} must be rejected`);
      } catch (err) {
        expect(err).toBeInstanceOf(EcfError);
        expect((err as EcfError).code).toBe("validation");
        expect((err as EcfError).message).toMatch(/env-key grammar|reserved/);
      }
    }
  });

  it("rejects reserved-key variants (case-insensitive), not just exact reserved names", () => {
    const variants = [
      "woodpecker_agent_secret",
      "Woodpecker_Agent_Token",
      "WOODPECKER_max_workflows",
      "woodpecker_MAX_WORKFLOWS",
    ];
    for (const key of variants) {
      expect(() =>
        buildBootstrap({
          woodpeckerServer: SERVER,
          agentImage: IMAGE,
          agentName: "ecf-wp-deadbeef",
          token: "agent-token-xyz",
          env: { [key]: "attacker-value" },
        }),
      ).toThrow(EcfError);
    }
  });

  it("rejects values that could inject newline/KEY=VALUE lines or break EnvironmentFile quoting", () => {
    const badValues = [
      "benign\nWOODPECKER_MAX_WORKFLOWS=8", // EnvironmentFile line injection
      'x"\nWOODPECKER_AGENT_SECRET=evil', // quote escape + line injection
      "line1\r\ninjected=1", // CRLF smuggling
      "tab\tvalue", // control character
      "null\0byte",
      "back\\slash-value", // escape smuggling in double-quoted env files
      'already"quoted',
    ];
    for (const value of badValues) {
      expect(() =>
        buildBootstrap({
          woodpeckerServer: SERVER,
          agentImage: IMAGE,
          agentName: "ecf-wp-deadbeef",
          token: "agent-token-xyz",
          env: { ECF_EXTRA: value },
        }),
      ).toThrow(EcfError);
    }
  });

  it("keeps portable values working: hosts, URLs, comma lists, spaces (still correctly quoted)", () => {
    const spec = buildBootstrap({
      woodpeckerServer: SERVER,
      agentImage: IMAGE,
      agentName: "ecf-wp-deadbeef",
      token: "agent-token-xyz",
      env: {
        ECF_ALLOWLIST: "ghcr.io,example.com",
        ECF_PROXY: "http://10.0.0.1:3128",
        WOODPECKER_LABELS: "repo:ecf,queue:elastic",
      },
    });
    const ud = renderUserData(spec);
    expect(ud).toContain("ECF_ALLOWLIST='ghcr.io,example.com'");
    expect(ud).toContain("ECF_PROXY='http://10.0.0.1:3128'");
    expect(ud).toContain("WOODPECKER_LABELS='repo:ecf,queue:elastic'");
    // digest/single-workflow invariants unchanged
    expect(ud).toContain("WOODPECKER_MAX_WORKFLOWS='1'");
    expect(ud).toContain(`@sha256:${DIGEST}`);
  });
});
