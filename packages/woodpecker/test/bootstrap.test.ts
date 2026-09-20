/**
 * Bootstrap spec + renderers: G3 digest pinning, P9 no long-lived cloud
 * credentials in user-data, and well-formed elastic/pool launch commands.
 */
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { buildBootstrap, pinnedAgentImage, renderPoolCommand, renderUserData } from "../src/bootstrap.ts";

const DIGEST = "a".repeat(64);
const IMAGE = `woodpeckerci/woodpecker-agent:v2.11.0@sha256:${DIGEST}`;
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
    expect(b.agent_image).toBe("woodpeckerci/woodpecker-agent:v2.11.0");
    expect(b.agent_image_digest).toBe(`sha256:${DIGEST}`);
    expect(pinnedAgentImage(b)).toBe(IMAGE);
    expect(b.woodpecker_server).toBe(SERVER);
    expect(b.agent_token).toBe("agent-token-xyz");
    expect(b.agent_name).toBe("ecf-wp-deadbeef");
    expect(b.egress_class).toBe("registries");
  });

  it("refuses an image without a digest with EcfError(validation)", () => {
    try {
      spec({ agentImage: "woodpeckerci/woodpecker-agent:v2.11.0" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EcfError);
      expect((err as EcfError).code).toBe("validation");
      expect((err as EcfError).message).toMatch(/pinned by digest/);
    }
  });

  it("refuses an empty digest with EcfError(validation)", () => {
    expect(() => spec({ agentImage: "woodpeckerci/woodpecker-agent:v2.11.0@" })).toThrowError(EcfError);
    try {
      spec({ agentImage: "img@sha256:" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as EcfError).code).toBe("validation");
    }
  });

  it("refuses a malformed digest with EcfError(validation)", () => {
    expect(() => spec({ agentImage: `woodpeckerci/woodpecker-agent:v2.11.0@sha256:${"a".repeat(63)}` })).toThrowError(
      EcfError,
    );
  });
});

describe("renderUserData (elastic VM cloud-init)", () => {
  it("is a shell script that runs the digest-pinned image with the agent env", () => {
    const ud = renderUserData(spec());
    expect(ud.startsWith("#!/bin/bash")).toBe(true);
    expect(ud).toContain("set -euo pipefail");
    // pinned BY DIGEST (G3) — the tag alone must never be what gets run
    expect(ud).toContain(`@sha256:${DIGEST}`);
    expect(ud).toContain("docker");
    expect(ud).toContain("nerdctl"); // runtime fallback
    expect(ud).toContain("--restart on-failure");
    // required agent env
    expect(ud).toContain(`WOODPECKER_SERVER='${SERVER}'`);
    expect(ud).toContain("WOODPECKER_AGENT_SECRET='agent-token-xyz'");
    expect(ud).toContain("WOODPECKER_AGENT_TOKEN='agent-token-xyz'");
    expect(ud).toContain("WOODPECKER_HOSTNAME='ecf-wp-deadbeef'");
    expect(ud).toContain("WOODPECKER_MAX_WORKFLOWS='1'"); // single-workflow concurrency (M7)
    expect(ud).toContain("ECF_EGRESS_CLASS='registries'");
  });

  it("carries extra env (egress allowlist etc.) into the container", () => {
    const ud = renderUserData(spec({ egressClass: "allowlist", env: { ECF_ALLOWLIST: "ghcr.io,example.com" } }));
    expect(ud).toContain("ECF_EGRESS_CLASS='allowlist'");
    expect(ud).toContain("ECF_ALLOWLIST='ghcr.io,example.com'");
  });

  it("contains NO plaintext long-lived cloud credentials (P9 / §16.2)", () => {
    const ud = renderUserData(spec());
    // The only secret allowed is the per-lease Woodpecker agent token.
    const forbidden = [
      /ACCESS_KEY_ID/i,
      /ACCESS_KEY_SECRET/i,
      /SECRET_ACCESS_KEY/i,
      /ALIBABA_CLOUD_ACCESS/i,
      /ALIYUN_ACCESS/i,
      /OSS_ACCESS/i,
      /GIT_TOKEN/i,
      /\bLTAI[0-9A-Za-z]{6,}/, // Aliyun AccessKeyId prefix
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    ];
    for (const re of forbidden) expect(ud).not.toMatch(re);
    // the agent token itself IS present (that is the short-lived credential)
    expect(ud).toContain("agent-token-xyz");
  });

  it("shell-quotes values so a token with a single quote cannot break out", () => {
    const ud = renderUserData(spec({ token: "to'ken" }));
    expect(ud).toContain(`WOODPECKER_AGENT_TOKEN='to'\\''ken'`);
  });
});

describe("renderPoolCommand (fixed-pool one-liner)", () => {
  it("is a single-line foreground docker run with the pinned image and env", () => {
    const cmd = renderPoolCommand(spec());
    expect(cmd).not.toContain("\n"); // one line
    expect(cmd.startsWith("docker run --rm")).toBe(true);
    expect(cmd).toContain("--name 'ecf-wp-deadbeef'");
    expect(cmd).not.toContain(" -d "); // foreground: the job pipeline owns it
    expect(cmd).toContain(`@sha256:${DIGEST}`);
    expect(cmd).toContain(`WOODPECKER_SERVER='${SERVER}'`);
    expect(cmd).toContain("WOODPECKER_AGENT_SECRET='agent-token-xyz'");
    expect(cmd).toContain("WOODPECKER_AGENT_TOKEN='agent-token-xyz'");
    expect(cmd).toContain("ECF_EGRESS_CLASS='registries'");
    // ends with the pinned image reference
    expect(cmd.trimEnd().endsWith(`'woodpeckerci/woodpecker-agent:v2.11.0@sha256:${DIGEST}'`)).toBe(true);
  });
});
