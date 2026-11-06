/**
 * Bootstrap spec + renderers: G3 digest pinning, P9 no long-lived cloud
 * credentials in user-data, and Woodpecker 3.18.1 agent env invariants.
 */
import { describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    expect(cmd.startsWith("docker run --pull=never --rm")).toBe(true);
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
  /** Extract the EnvironmentFile body lines from a rendered user-data script. */
  function envFileLines(userData: string): string[] {
    const start = userData.indexOf("<<'ECF_ENV_EOF'");
    const begin = userData.indexOf("\n", start) + 1;
    const end = userData.indexOf("\nECF_ENV_EOF", begin);
    return userData.slice(begin, end).split("\n");
  }

  /** Parse one KEY=VALUE line, undoing the renderer's systemd double-quote escapes. */
  function parseSystemdEnvLine(line: string): [string, string] {
    const eq = line.indexOf("=");
    const key = line.slice(0, eq);
    let value = line.slice(eq + 1);
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
      let out = "";
      for (let i = 0; i < value.length; i++) {
        if (value[i] === "\\" && i + 1 < value.length) {
          i++;
          out += value[i] === "n" ? "\n" : value[i]; // \\ -> \, \" -> "
        } else {
          out += value[i];
        }
      }
      value = out;
    }
    return [key, value];
  }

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

  it("rejects values carrying line-injecting control characters (newline / KEY=VALUE / EnvironmentFile line injection)", () => {
    const badValues = [
      "benign\nWOODPECKER_MAX_WORKFLOWS=8", // EnvironmentFile line injection
      'x"\nWOODPECKER_AGENT_SECRET=evil', // quote + line injection
      "line1\r\ninjected=1", // CRLF smuggling
      "line1\rinjected=1", // bare CR smuggling
      "null\0byte",
      "vert\u000Btab",
      "form\u000Cfeed",
      "del\u007Fchar",
      "esc\u001B[31m",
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

  it("accepts quote/backslash/tab values and escapes them correctly for BOTH renderers (no over-broad ban)", () => {
    const PATH_VALUE = "C:\\Program Files\\ecf";
    const GREET_VALUE = 'say "hello" now';
    const spec = buildBootstrap({
      woodpeckerServer: SERVER,
      agentImage: IMAGE,
      agentName: "ecf-wp-deadbeef",
      token: "agent-token-xyz",
      env: { ECF_PATH: PATH_VALUE, ECF_GREET: GREET_VALUE, ECF_LABEL: "col1\tcol2" },
    });

    // Shell renderer: POSIX single quoting — backslash, double quote and tab
    // are literal inside single quotes.
    const ud = renderUserData(spec);
    expect(ud).toContain(`-e ECF_PATH='${PATH_VALUE}'`);
    expect(ud).toContain(`-e ECF_GREET='${GREET_VALUE}'`);
    const cmd = renderPoolCommand(spec);
    expect(cmd).toContain(`ECF_PATH='${PATH_VALUE}'`);
    expect(cmd).toContain(`ECF_GREET='${GREET_VALUE}'`);

    // systemd EnvironmentFile renderer: double-quoted with `\` → `\\` and
    // `"` → `\"`; a round-trip through systemd's unquoting restores the exact
    // value (no line can be injected — CR/LF are refused at admission).
    const envFile = ud.slice(ud.indexOf("cat > /etc/ecf-agent/env <<'ECF_ENV_EOF'"));
    expect(envFile).toContain('ECF_PATH="C:\\\\Program Files\\\\ecf"');
    expect(envFile).toContain('ECF_GREET="say \\"hello\\" now"');
    expect(envFile).toContain('ECF_LABEL="col1\tcol2"');
    for (const line of envFileLines(envFile)) {
      const [key, value] = parseSystemdEnvLine(line);
      if (key === "ECF_PATH") expect(value).toBe(PATH_VALUE);
      if (key === "ECF_GREET") expect(value).toBe(GREET_VALUE);
      if (key === "ECF_LABEL") expect(value).toBe("col1\tcol2");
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


describe("C03 trusted Cell proxy bootstrap", () => {
  const trustedEnv = {
    HTTP_PROXY: "http://10.12.1.8:3128/",
    HTTPS_PROXY: "http://10.12.1.8:3129/",
    http_proxy: "http://10.12.1.8:3128/",
    https_proxy: "http://10.12.1.8:3129/",
    ALL_PROXY: "http://10.12.1.8:3129/",
    all_proxy: "http://10.12.1.8:3129/",
    NO_PROXY: "",
    no_proxy: "",
    ECF_CELL_ID: "cell-c03",
    ECF_CELL_CONFIG_REVISION: "a".repeat(64),
    ECF_CELL_PROXY_HTTPS_URL: "http://10.12.1.8:3129/",
    ECF_WORKER_READINESS_ENABLED: "1",
    ECF_WORKER_READINESS_TIMEOUT_MS: "5000",
    ECF_WORKER_READINESS_BACKOFF_BASE_MS: "1000",
    ECF_WORKER_READINESS_BACKOFF_MAX_MS: "30000",
  };

  it("fixed-pool readiness requires curl to complete through the CONNECT tunnel", () => {
    const command = renderPoolCommand(spec(), trustedEnv);
    const gate = command.slice(0, command.indexOf("docker run --pull=never --rm"));
    expect(gate).toContain('if code="$(curl --proxy "$HTTPS_PROXY" --proxytunnel');
    expect(gate).toContain('case "$code" in 2??) proxy_ok=1;; *) proxy_ok=0;; esac');
    expect(gate).toContain("proxy_ok=0");
    // The proxy CONNECT probe itself must not swallow curl failures: a 200
    // CONNECT followed by tunnel close must still count as proxy_ok=0. The
    // controller TCP probe legitimately keeps `|| true` (only its connect
    // time matters), so scope the negative to the proxy statement.
    const proxyProbe = gate.slice(gate.indexOf('if code="$(curl --proxy'), gate.indexOf('case "$code"'));
    expect(proxyProbe).not.toContain("|| true");
  });

  it("rejects HTTP Woodpecker server URLs when trusted readiness is enabled", () => {
    const httpSpec = spec({ woodpeckerServer: "http://wp.example.com" });
    expect(() => renderUserData(httpSpec, trustedEnv)).toThrow(/requires an HTTPS Woodpecker server URL/);
    expect(() => renderPoolCommand(httpSpec, trustedEnv)).toThrow(/requires an HTTPS Woodpecker server URL/);
  });

  it("exports trusted proxy before apt/curl and configures both systemd and OpenRC runtime services", () => {
    const ud = renderUserData(spec(), trustedEnv);
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
      const exportAt = ud.indexOf(`export ${key}=`);
      expect(exportAt).toBeGreaterThanOrEqual(0);
      expect(exportAt).toBeLessThan(ud.indexOf("apt-get update"));
    }
    expect(ud).toContain('Environment="HTTPS_PROXY=http://10.12.1.8:3129/"');
    expect(ud).toContain("ECF_PROXY_OPENRC_EOF");
    expect(ud).toContain("export HTTPS_PROXY='http://10.12.1.8:3129/'");
    expect(ud).toContain('rc-service "$openrc_service" restart');
    expect(ud).toContain("ECF_CELL_ID=cell-c03");
    expect(ud).toContain("ECF_WORKER_READINESS_ENABLED=1");
  });

  it("fails closed when readiness is enabled but the trusted HTTPS proxy is absent", () => {
    const malformed = { ...trustedEnv, HTTPS_PROXY: "" };
    const ud = renderUserData(spec(), malformed);
    expect(ud).toContain('if [ -z "${HTTPS_PROXY:-}" ]; then');
    expect(ud).toContain("reason=gate_unavailable");
    expect(ud).toContain('curl --proxy "${HTTPS_PROXY:-}"');
  });

  it("overrides caller proxy/bypass values with the trusted plan and rejects caller Cell identity", () => {
    for (const key of ["HTTP_PROXY", "https_proxy", "ALL_PROXY", "NO_PROXY"]) {
      const userData = renderUserData(spec({ env: { [key]: "caller-value" } }), trustedEnv);
      const poolCommand = renderPoolCommand(spec({ env: { [key]: "caller-value" } }), trustedEnv);
      expect(userData).toContain("HTTPS_PROXY=");
      expect(poolCommand).toContain("-e HTTPS_PROXY='http://10.12.1.8:3129/'");
      expect(userData).not.toContain("caller-value");
      expect(poolCommand).not.toContain("caller-value");
    }
    expect(() => renderUserData(spec({ env: { ECF_CELL_ID: "attacker-cell" } }), trustedEnv)).toThrow(EcfError);
    expect(() => renderPoolCommand(spec({ env: { ECF_CELL_ID: "attacker-cell" } }), trustedEnv)).toThrow(EcfError);
  });

  it("rejects caller Docker endpoint/context overrides when trusted readiness is active", () => {
    for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"]) {
      const input = spec({ env: { [key]: "caller-selected-endpoint" } });
      expect(() => renderUserData(input, trustedEnv)).toThrow(EcfError);
      expect(() => renderPoolCommand(input, trustedEnv)).toThrow(EcfError);
    }
  });

  it("keeps legacy request-owned proxy env compatible when no trusted Cell plan exists", () => {
    const legacy = spec({ env: { HTTPS_PROXY: "http://legacy-proxy:3128/" } });
    expect(() => renderUserData(legacy)).not.toThrow();
    expect(renderPoolCommand(legacy)).toContain("HTTPS_PROXY='http://legacy-proxy:3128/'");
  });

  it("hard-gates fixed-pool Woodpecker registration before the container starts", () => {
    const command = renderPoolCommand(spec(), trustedEnv);
    const dockerRun = command.indexOf("docker run --pull=never --rm");
    expect(dockerRun).toBeGreaterThan(0);
    expect(command.indexOf("worker_readiness_ok")).toBeGreaterThanOrEqual(0);
    expect(command.indexOf("worker_readiness_ok")).toBeLessThan(dockerRun);
    for (const stage of ["proxy_https_connect", "controller_tcp", "runtime_capability"]) {
      expect(command.slice(0, dockerRun)).toContain(`stage=${stage}`);
    }
    expect(command.slice(0, dockerRun)).not.toContain("10.12.1.8");
    expect(command.slice(0, dockerRun)).not.toContain("agent-token-xyz");
    expect(command.slice(0, dockerRun)).toContain("controller_url='https://wp.example.com'");
  });

  it("hard-gates agent admission: readiness probes run fail-closed before any agent start", () => {
    const ud = renderUserData(spec(), trustedEnv);
    const probeStart = ud.indexOf("ecf_readiness_proxy_connect() {");
    const gateDef = ud.indexOf("ecf_worker_readiness_gate() {");
    const gateCall = ud.indexOf("ecf_worker_readiness_gate 'https://wp.example.com' || exit 1");
    expect(probeStart).toBeGreaterThan(-1);
    expect(gateDef).toBeGreaterThan(probeStart);
    expect(gateCall).toBeGreaterThan(gateDef);
    // the gate precedes BOTH start paths and the runtime proxy mutation
    expect(gateCall).toBeLessThan(ud.indexOf('configure_ecf_runtime_proxy "$RUNTIME"'));
    expect(gateCall).toBeLessThan(ud.indexOf('"$RUNTIME" run -d'));
    expect(gateCall).toBeLessThan(ud.indexOf("systemctl restart ecf-woodpecker-agent"));
    // three typed probe stages + bounded circuit backoff
    for (const stage of ["proxy_https_connect", "controller_tcp", "runtime_capability"]) {
      expect(ud).toContain(`stage=${stage}`);
    }
    expect(ud).toContain("worker_readiness_exhausted stage=$stage attempts=3");
    expect(ud).toContain('while [ "$attempt" -le 3 ]; do\n    stage=proxy_https_connect');
    // readiness bounds are projected from the trusted env, not caller input
    expect(ud).toContain("export ECF_WORKER_READINESS_TIMEOUT_MS='5000'");
    expect(ud).toContain("export ECF_WORKER_READINESS_BACKOFF_MAX_MS='30000'");
    // typed diagnostics never echo endpoints or tokens (P9/§16.2)
    const gateBlock = ud.slice(probeStart, gateCall);
    expect(gateBlock).not.toContain("wp.example.com");
    expect(gateBlock).not.toContain("agent-token-xyz");
    expect(gateBlock).not.toContain("10.12.1.8");
    // legacy non-Cell bootstrap keeps the same inert gate (returns 0 without trusted proxy)
    const legacy = renderUserData(spec());
    expect(legacy.indexOf("ecf_worker_readiness_gate 'https://wp.example.com' || exit 1")).toBeGreaterThan(-1);
    expect(legacy).toContain('if [ "${ECF_WORKER_READINESS_ENABLED:-0}" != "1" ]; then return 0; fi');
    expect(legacy).toContain('if [ -z "${HTTPS_PROXY:-}" ]; then');
    expect(legacy).not.toContain("export HTTPS_PROXY=");
  });
  
  it("requires a working container runtime even when the baked host agent service is present", () => {
    const ud = renderUserData(spec(), trustedEnv);
    const start = ud.indexOf("ecf_readiness_runtime_capability() {");
    const end = ud.indexOf("ecf_worker_readiness_gate() {", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const runtimeGate = ud.slice(start, end);
    // Docker backend requires Docker Engine; local backend uses the selected
    // container runtime only when the agent itself is containerized.
    expect(runtimeGate).not.toContain("/usr/local/bin/woodpecker-agent");
    expect(runtimeGate).toContain('case "$backend" in');
    expect(runtimeGate).toContain("docker|auto-detect)");
    expect(runtimeGate).toContain("local)");
    expect(runtimeGate).toContain("docker version");
    expect(runtimeGate).toContain("nerdctl info");
    expect(runtimeGate).toContain('[ "$RUNTIME" = docker ] || return 1');
    expect(runtimeGate).toContain('if [ "${HOST_AGENT:-0}" = "1" ]; then return 0; fi');
  });

});


describe("C03 backend projection", () => {
  it("defaults the containerized agent to local and mounts Docker socket only for Docker backend", () => {
    const local = renderUserData(spec());
    expect(local).toContain("-e WOODPECKER_BACKEND='local'");
    expect(local).not.toContain("-v /var/run/docker.sock:/var/run/docker.sock");

    const poolLocal = renderPoolCommand(spec());
    expect(poolLocal).toContain("-e WOODPECKER_BACKEND='local'");

    const docker = renderUserData(spec({ env: { WOODPECKER_BACKEND: "docker" } }));
    expect(docker).toContain("-v /var/run/docker.sock:/var/run/docker.sock");

    const poolDocker = renderPoolCommand(spec({ env: { WOODPECKER_BACKEND: "docker" } }));
    expect(poolDocker).toContain("-v /var/run/docker.sock:/var/run/docker.sock");
  });
});

// ---------------------------------------------------------------------------
// C03 selected-runtime behavioral gate smoke (subprocess): the rendered gate
// functions are extracted from the real user-data and executed by bash against
// a fake CONNECT proxy, a fake controller and stub docker/nerdctl binaries.
// Covers the six selected-runtime scenarios: a healthy selected runtime passes;
// a healthy UNSELECTED runtime never rescues an unhealthy selected one; empty
// or unknown selection fails closed; a baked host-agent service never
// substitutes for a working selected runtime.
// ---------------------------------------------------------------------------
describe("C03 selected-runtime behavioral gate smoke", () => {
  const bashProbe = spawnSync("bash", ["-c", "command -v curl >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1"], { encoding: "utf8" });
  const itShell = bashProbe.status === 0 ? it : it.skip;

  function listen(onConnection: (socket: net.Socket) => void): Promise<{ server: net.Server; port: number }> {
    const server = net.createServer(onConnection);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as net.AddressInfo).port }));
    });
  }

  /** Fake CONNECT proxy that establishes a real TCP tunnel to the requested target. */
  function startConnectProxy() {
    return listen((client) => {
      let header = "";
      const onData = (buf: Buffer) => {
        header += buf.toString("latin1");
        const end = header.indexOf("\r\n\r\n");
        if (end < 0) return;
        client.off("data", onData);
        const line = header.slice(0, header.indexOf("\r\n"));
        const match = /^CONNECT (\[[^\]]+\]|[^:]+):(\d+) HTTP\/1\.[01]$/.exec(line);
        if (!match) {
          client.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        const host = match[1]!.replace(/^\[|\]$/g, "");
        const port = Number(match[2]);
        const upstream = net.connect({ host, port }, () => {
          client.write("HTTP/1.1 200 Connection established\r\n\r\n");
          const remainder = Buffer.from(header.slice(end + 4), "latin1");
          if (remainder.length > 0) upstream.write(remainder);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.once("error", () => client.destroy());
        client.once("error", () => upstream.destroy());
        client.once("close", () => upstream.destroy());
      };
      client.on("data", onData);
    });
  }

  /** Deliberately broken proxy: claims CONNECT success, then closes the tunnel. */
  function startClosedTunnelProxy() {
    return listen((socket) => {
      socket.once("data", () => socket.end("HTTP/1.1 200 Connection established\r\n\r\n"));
    });
  }

  /** Fake controller: accepts direct TCP and answers 204. */
  function startController() {
    return listen((socket) => {
      socket.once("data", () => socket.end("HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n"));
    });
  }

  /** Stub docker/nerdctl binaries: "healthy" prints a version, "dead" exits 1. */
  function runtimeStubDir(stubs: { docker?: "healthy" | "dead"; nerdctl?: "healthy" | "dead" }): string {
    const dir = mkdtempSync(join(tmpdir(), "ecf-rt-stub-"));
    for (const [name, health] of Object.entries(stubs)) {
      const body = health === "healthy"
        ? name === "docker" ? "#!/bin/sh\necho 27.0.3\n" : "#!/bin/sh\necho 'Client: v2.0.0\nServer: containerd v1.7'\n"
        : "#!/bin/sh\nexit 1\n";
      writeFileSync(join(dir, name), body);
      chmodSync(join(dir, name), 0o755);
    }
    return dir;
  }

  /** Extract the three rendered probe functions from the real user-data. */
  function extractGateFunctions(ud: string): string {
    const lines = ud.split("\n");
    const start = lines.indexOf("ecf_readiness_proxy_connect() {");
    const gateStart = lines.indexOf("ecf_worker_readiness_gate() {");
    if (start < 0 || gateStart <= start) throw new Error("rendered gate functions not found");
    let end = -1;
    for (let j = gateStart + 1; j < lines.length; j++) {
      if (lines[j] === "}") { end = j; break; }
    }
    if (end < 0) throw new Error("gate function end not found");
    return lines.slice(start, end + 1).join("\n");
  }

  /** Extract the rendered RUNTIME selection block (must fail closed on none). */
  function extractRuntimeSelect(ud: string): string {
    const lines = ud.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]?.includes("then RUNTIME=docker")) continue;
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
        if (lines[j]?.trim() === "fi") {
          const block = lines.slice(i, j + 1).join("\n");
          if (block.includes("RUNTIME=''")) return block;
          break;
        }
      }
    }
    throw new Error("RUNTIME selection block not found");
  }

  /** Async spawn: the in-process fake proxy/controller must stay responsive while curl probes them (spawnSync would block the event loop and every probe would time out). */
  function runBash(script: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn("bash", ["-c", script], { timeout: 25_000 });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d) => (stdout += d));
      child.stderr?.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ status: code, stdout, stderr }));
    });
  }

  async function runGate(opts: {
    ud: string;
    stubPath: string;
    proxyPort: number;
    controllerPort: number;
    forceRuntime?: string;
    hostAgent?: boolean;
    backend?: string;
  }): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const gate = extractGateFunctions(opts.ud);
    const select = opts.forceRuntime === undefined ? extractRuntimeSelect(opts.ud) : `RUNTIME='${opts.forceRuntime}'`;
    const script = [
      "set -u",
      // Controlled PATH: the stub dir first, then ONLY the curl/timeout
      // directories — a system docker/nerdctl in the ambient PATH must never
      // leak into the selection. MSYS bash only resolves POSIX-style PATH
      // entries, so a Windows stub dir is converted with cygpath when present.
      "CURL_DIR=\"$(dirname \"$(command -v curl)\")\"",
      "TIMEOUT_DIR=\"$(dirname \"$(command -v timeout)\")\"",
      `STUB='${opts.stubPath.replace(/\\/g, "/")}'`,
      "if command -v cygpath >/dev/null 2>&1; then STUB=\"$(cygpath -u \"$STUB\")\"; fi",
      "export PATH=\"$STUB:$CURL_DIR:$TIMEOUT_DIR\"",
      `export HTTPS_PROXY='http://127.0.0.1:${opts.proxyPort}/'`,
      "export HTTP_PROXY=''",
      "export NO_PROXY=''",
      "export ECF_WORKER_READINESS_ENABLED=1",
      "export ECF_WORKER_READINESS_TIMEOUT_MS=1500",
      "export ECF_WORKER_READINESS_BACKOFF_BASE_MS=40",
      "export ECF_WORKER_READINESS_BACKOFF_MAX_MS=160",
      `export WOODPECKER_BACKEND='${opts.backend ?? (opts.hostAgent ? "docker" : "local")}'`,
      `export HOST_AGENT=${opts.hostAgent ? "1" : "0"}`,
      select,
      gate,
      "if ecf_worker_readiness_gate 'http://127.0.0.1:" + opts.controllerPort + "/healthz'; then",
      '  echo "SMOKE_GATE=PASS runtime=$RUNTIME"',
      "else",
      '  echo "SMOKE_GATE=FAIL runtime=$RUNTIME"',
      "fi",
    ].join("\n");
    return runBash(script);
  }

  itShell("a0) a proxy that returns CONNECT 200 but closes the tunnel fails readiness", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startClosedTunnelProxy(), startController()]);
    const stubDir = runtimeStubDir({ docker: "healthy" });
    try {
      const r = await runGate({ ud: renderUserData(spec()), stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=FAIL runtime=docker");
      expect(r.stderr).toContain("worker_readiness_exhausted stage=proxy_https_connect");
      expect(r.stderr).not.toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("a) selected docker healthy → gate passes", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ docker: "healthy" });
    try {
      const r = await runGate({ ud: renderUserData(spec()), stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=PASS runtime=docker");
      expect(r.stderr).toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("b) selected docker unhealthy while nerdctl is healthy → gate fails on runtime_capability", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ docker: "dead", nerdctl: "healthy" });
    try {
      const r = await runGate({ ud: renderUserData(spec()), stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=FAIL runtime=docker");
      expect(r.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
      expect(r.stderr).not.toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("c) selected nerdctl healthy → gate passes", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ nerdctl: "healthy" });
    try {
      const r = await runGate({ ud: renderUserData(spec()), stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=PASS runtime=nerdctl");
      expect(r.stderr).toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("d) selected nerdctl unhealthy while docker is healthy → gate fails, no docker fallback", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ docker: "healthy", nerdctl: "dead" });
    try {
      const r = await runGate({
        ud: renderUserData(spec()),
        stubPath: stubDir,
        proxyPort: proxy.port,
        controllerPort: controller.port,
        forceRuntime: "nerdctl",
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=FAIL runtime=nerdctl");
      expect(r.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
      expect(r.stderr).not.toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("e) empty or unknown runtime selection → gate fails closed", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ docker: "healthy", nerdctl: "healthy" });
    try {
      const ud = renderUserData(spec());
      const empty = await runGate({ ud, stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port, forceRuntime: "" });
      expect(empty.status).toBe(0);
      expect(empty.stdout).toContain("SMOKE_GATE=FAIL runtime=");
      expect(empty.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
      const unknown = await runGate({ ud, stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port, forceRuntime: "podman" });
      expect(unknown.status).toBe(0);
      expect(unknown.stdout).toContain("SMOKE_GATE=FAIL runtime=podman");
      expect(unknown.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("f) baked host-agent service never substitutes for a working selected runtime", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    // HOST_AGENT=1 (baked image with the agent as a host service) and the
    // selected docker engine present but dead: admission must still fail.
    const stubDir = runtimeStubDir({ docker: "dead", nerdctl: "healthy" });
    try {
      const r = await runGate({
        ud: renderUserData(spec()),
        stubPath: stubDir,
        proxyPort: proxy.port,
        controllerPort: controller.port,
        hostAgent: true,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=FAIL runtime=docker");
      expect(r.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
      expect(r.stderr).not.toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });
  itShell("g) a baked local-backend agent does not require a container daemon", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({});
    try {
      const r = await runGate({
        ud: renderUserData(spec()),
        stubPath: stubDir,
        proxyPort: proxy.port,
        controllerPort: controller.port,
        forceRuntime: "",
        hostAgent: true,
        backend: "local",
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=PASS runtime=");
      expect(r.stderr).toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("h) a nerdctl-only host cannot satisfy the baked Docker backend", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ nerdctl: "healthy" });
    try {
      const r = await runGate({
        ud: renderUserData(spec()),
        stubPath: stubDir,
        proxyPort: proxy.port,
        controllerPort: controller.port,
        hostAgent: true,
        backend: "docker",
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=FAIL runtime=nerdctl");
      expect(r.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
      expect(r.stderr).not.toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

});
