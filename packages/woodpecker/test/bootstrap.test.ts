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
    // The host service is only the agent process; pipeline execution still
    // requires a responsive Docker or nerdctl daemon.
    expect(runtimeGate).not.toContain("/usr/local/bin/woodpecker-agent");
    expect(runtimeGate).toContain("docker version");
    expect(runtimeGate).toContain("nerdctl info");
    expect(runtimeGate).toContain('case "$RUNTIME" in');
    expect(runtimeGate).toContain("docker)");
    expect(runtimeGate).toContain("nerdctl)");
    expect(runtimeGate).not.toContain("if command -v docker");
    expect(runtimeGate).not.toContain("if command -v nerdctl");
  });

});
