import { describe, expect, it } from "vitest";
import { buildSystem, v06DeploymentDomain } from "../src/compose.ts";
import { loadConfig } from "../src/config.ts";
import { runCli } from "../src/main.ts";
import type { CommandContext } from "../src/context.ts";

function ctx() {
  const out: string[] = [];
  const err: string[] = [];
  const context: CommandContext = {
    env: {},
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  };
  return { context, out, err };
}

describe("X01 CLI v0.6 convergence", () => {
  it("keeps legacy config out of v0.6 domain and derives one immutable domain only after opt-in", () => {
    const legacy = loadConfig("", {}, {
      deployment: "dep-a",
      agentSecret: "agent-secret",
    }).config;
    expect(v06DeploymentDomain(legacy)).toBeUndefined();

    const enabled = loadConfig("", {}, {
      deployment: "tenant-a-cell",
      agentSecret: "agent-secret",
      v06: {
        workspace: { enabled: true, profileRef: "workspace-profile-01" },
      },
    }).config;
    expect(v06DeploymentDomain(enabled)).toEqual({
      tenant: "tenant-a-cell",
      deployment_id: "tenant-a-cell",
    });
  });

  it("buildSystem wires v0.6 once and reports missing assertion channel fail-closed", async () => {
    const config = loadConfig("", {}, {
      deployment: "tenant-a-cell",
      homeRegion: "fake-east",
      agentSecret: "agent-secret",
      dbPath: ":memory:",
      providers: { fake: true },
      storage: { scheme: "mem" },
      v06: {
        workspace: { enabled: true, profileRef: "workspace-profile-01" },
      },
    }).config;
    const system = buildSystem(config, { dev: true, env: {} });
    try {
      expect(system.cp.v06CommandService).not.toBeNull();
      expect(system.warnings.some((x) => x.includes("principalChannel") && x.includes("fail-closed"))).toBe(true);
    } finally {
      await system.dispose();
    }
  });

  it("registers the central ecf v06 command and help", async () => {
    const a = ctx();
    expect(await runCli(["v06", "--config", ""], a.context)).toBe(0);
    expect(a.out.join("\n")).toContain("BLOCKED_MISSING_EVIDENCE");

    const b = ctx();
    expect(await runCli(["help", "v06"], b.context)).toBe(0);
    expect(b.out.join("\n")).toContain("truthful capability projection");
  });
});
