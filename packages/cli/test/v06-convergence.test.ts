import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildSystem, v06DeploymentDomain } from "../src/compose.ts";
import { loadConfig, resolveEffectiveTenant } from "../src/config.ts";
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
  it("keeps legacy config out of v0.6 domain and never derives tenant from deployment id", () => {
    const legacy = loadConfig("", {}, {
      deployment: "dep-a",
      agentSecret: "agent-secret",
    }).config;
    expect(v06DeploymentDomain(legacy, null)).toBeUndefined();

    const enabled = loadConfig("", {}, {
      deployment: "dep-a",
      tenant: "tenant-a",
      agentSecret: "agent-secret",
      v06: {
        workspace: { enabled: true, profileRef: "workspace-profile-01" },
      },
    }).config;
    const resolution = resolveEffectiveTenant(enabled, null);
    expect(resolution).toEqual({ kind: "configured", tenant: "tenant-a" });
    expect(v06DeploymentDomain(enabled, "tenant-a")).toEqual({
      tenant: "tenant-a",
      deployment_id: "dep-a",
    });
  });

  it("rejects ambient tenant switching and unresolved v0.6 tenant before system composition", () => {
    expect(() => loadConfig("", { ECF_TENANT: "foreign" }, {
      deployment: "dep-a",
      agentSecret: "agent-secret",
    })).toThrow(/ECF_TENANT is not supported/);

    const unresolved = loadConfig("", {}, {
      deployment: "dep-a",
      agentSecret: "agent-secret",
      dbPath: ":memory:",
      providers: { fake: true },
      storage: { scheme: "mem" },
      v06: {
        workspace: { enabled: true, profileRef: "workspace-profile-01" },
      },
    }).config;
    expect(resolveEffectiveTenant(unresolved, null).kind).toBe("unresolved");
    expect(() => buildSystem(unresolved, { dev: true, env: {} }))
      .toThrow(/v0\.6 requires a proven deployment-effective tenant/);
  });

  it("preserves v0.5.1 freshness provenance: only provably fresh source-less dev may use default tenant", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "runx-x01-tenant-"));
    try {
      const dbPath = path.join(dir, "fresh.sqlite");
      const fresh = loadConfig("", {}, {
        deployment: "dev",
        agentSecret: "agent-secret",
        dbPath,
      }).config;
      expect(resolveEffectiveTenant(fresh, null, { cwd: dir }))
        .toEqual({ kind: "fresh-default", tenant: "default" });

      expect(resolveEffectiveTenant(fresh, path.join(dir, "ecf.config.json"), { cwd: dir }).kind)
        .toBe("unresolved");

      closeSync(openSync(dbPath, "w"));
      expect(resolveEffectiveTenant(fresh, null, { cwd: dir }).kind).toBe("unresolved");

      expect(() => loadConfig("", {}, {
        deployment: "dev",
        tenant: null,
        agentSecret: "agent-secret",
      })).toThrow(/invalid ecf config/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("buildSystem wires v0.6 once with the explicit tenant and reports missing assertion channel fail-closed", async () => {
    const config = loadConfig("", {}, {
      deployment: "dep-a",
      tenant: "tenant-a",
      homeRegion: "fake-east",
      agentSecret: "agent-secret",
      dbPath: ":memory:",
      providers: { fake: true },
      storage: { scheme: "mem" },
      v06: {
        workspace: { enabled: true, profileRef: "workspace-profile-01" },
      },
    }).config;
    const system = buildSystem(config, { dev: true, env: {}, configSource: null });
    try {
      expect(system.cp.config.effectiveTenant).toBe("tenant-a");
      expect(system.cp.v06CommandService).not.toBeNull();
      expect(system.warnings.some((x) => x.includes("principalChannel") && x.includes("fail-closed"))).toBe(true);
    } finally {
      await system.dispose();
    }
  });

  it("composes G01 with trusted security-context wrappers only when ingress is configured", async () => {
    const config = loadConfig("", {}, {
      deployment: "dep-a",
      tenant: "tenant-a",
      homeRegion: "fake-east",
      agentSecret: "agent-secret",
      dbPath: ":memory:",
      providers: { fake: true },
      storage: { scheme: "mem" },
      principalChannel: { secret: "x01-shared-principal-secret" },
      v06: {
        ingress: {
          enabled: true,
          provider: "cloudflare",
          providerProfileRef: "cf-profile-01",
          approvedCellIngressIdentityRef: "guard-a",
        },
      },
    }).config;
    const system = buildSystem(config, { dev: true, env: {}, configSource: null });
    try {
      expect(system.cp.v06IngressGuard).not.toBeNull();
      expect(system.cp.v06IngressGuard).not.toHaveProperty("admit");
      expect(Object.keys(system.cp.v06IngressGuard ?? {}).sort()).toEqual([
        "admitAuthenticated", "admitPrivate", "admitPublic",
        "revalidateAuthenticated", "revalidatePrivate", "revalidatePublic",
      ].sort());
    } finally {
      await system.dispose();
    }
  });

  it("registers the central ecf v06 command and help", async () => {
    const a = ctx();
    expect(await runCli(["v06", "--config", ""], a.context)).toBe(0);
    expect(a.out.join("\n")).toContain("NOT_QUALIFIED_DISABLED");

    const b = ctx();
    expect(await runCli(["help", "v06"], b.context)).toBe(0);
    expect(b.out.join("\n")).toContain("truthful capability projection");
  });
});
