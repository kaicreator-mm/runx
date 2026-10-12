import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandContext } from "../src/context.ts";
import { runV06Config } from "../src/commands/v06-config.ts";
import {
  CliV06OperatorConfigSchema,
  admitV06ExposureVisibility,
  projectV06OperatorConfig,
} from "../src/v06-product-config.ts";

describe("U01 safe v0.6 operator config", () => {
  it("accepts only opaque approved refs and rejects arbitrary path/secret/raw command fields", () => {
    const good = CliV06OperatorConfigSchema.parse({
      workspace: { enabled: true, profileRef: "workspace-profile-01" },
      network: { enabled: true, profileRef: "network-profile-01" },
      nativeRuntime: { enabled: false },
      ingress: {
        enabled: true,
        provider: "cloudflare",
        providerProfileRef: "cf-profile-01",
        approvedCellIngressIdentityRef: "guard-a",
        publicExposureEnabled: false,
      },
    });
    expect(good.workspace.profileRef).toBe("workspace-profile-01");

    for (const bad of [
      { workspace: { enabled: true, profileRef: "workspace-profile-01", nfsPath: "/srv/export" } },
      { network: { enabled: true, profileRef: "network-profile-01", proxyCommand: "squid -k reconfigure" } },
      { ingress: { enabled: true, provider: "cloudflare", providerProfileRef: "cf-01", approvedCellIngressIdentityRef: "guard-a", apiToken: "secret" } },
    ]) {
      expect(() => CliV06OperatorConfigSchema.parse(bad)).toThrow();
    }
  });

  it("never upgrades configured capability to qualified/healthy without evidence", () => {
    const config = CliV06OperatorConfigSchema.parse({
      workspace: { enabled: true, profileRef: "workspace-profile-01" },
      ingress: {
        enabled: true,
        provider: "cloudflare",
        providerProfileRef: "cf-profile-01",
        approvedCellIngressIdentityRef: "guard-a",
      },
    });
    const projected = projectV06OperatorConfig(config);
    expect(projected.find((x) => x.capability === "workspace_nfs")).toMatchObject({
      configured: true,
      qualification: "BLOCKED_MISSING_EVIDENCE",
      health: "UNKNOWN",
      conditional: true,
    });
    expect(projected.find((x) => x.capability === "native_runtime")).toMatchObject({
      configured: false,
      qualification: "NOT_QUALIFIED_DISABLED",
      health: "UNKNOWN",
    });
  });

  it("requires both operator permission and per-action explicit confirmation for public exposure", () => {
    const enabled = CliV06OperatorConfigSchema.parse({
      ingress: {
        enabled: true,
        provider: "cloudflare",
        providerProfileRef: "cf-profile-01",
        approvedCellIngressIdentityRef: "guard-a",
        publicExposureEnabled: true,
      },
    });
    expect(admitV06ExposureVisibility({
      config: enabled, visibility: "public", explicitPublicConfirmation: false,
    })).toEqual({ admitted: false, reason: "PUBLIC_CONFIRMATION_REQUIRED" });
    expect(admitV06ExposureVisibility({
      config: enabled, visibility: "public", explicitPublicConfirmation: true,
    })).toEqual({ admitted: true });

    const disabled = CliV06OperatorConfigSchema.parse({
      ingress: {
        enabled: true,
        provider: "cloudflare",
        providerProfileRef: "cf-profile-01",
        approvedCellIngressIdentityRef: "guard-a",
        publicExposureEnabled: false,
      },
    });
    expect(admitV06ExposureVisibility({
      config: disabled, visibility: "public", explicitPublicConfirmation: true,
    })).toEqual({ admitted: false, reason: "PUBLIC_EXPOSURE_DISABLED" });
  });

  it("CLI projection prints safe references/statuses but never unrelated secrets", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ecf-u01-"));
    try {
      const configPath = path.join(dir, "ecf.config.json");
      writeFileSync(configPath, JSON.stringify({
        deployment: "tenant-a-cell",
        agentSecret: "agent-secret-never-print",
        adminToken: "admin-token-never-print",
        v06: {
          workspace: { enabled: true, profileRef: "workspace-profile-01" },
          ingress: {
            enabled: true,
            provider: "cloudflare",
            providerProfileRef: "cf-profile-01",
            approvedCellIngressIdentityRef: "guard-a",
            publicExposureEnabled: true,
          },
        },
      }), "utf8");
      const out: string[] = [];
      const ctx: CommandContext = {
        env: {},
        stdout: (line) => out.push(line),
        stderr: () => undefined,
      };
      expect(await runV06Config(["--config", configPath, "--json"], ctx)).toBe(0);
      const text = out.join("\n");
      expect(text).toContain("workspace-profile-01");
      expect(text).toContain("BLOCKED_MISSING_EVIDENCE");
      expect(text).not.toContain("agent-secret-never-print");
      expect(text).not.toContain("admin-token-never-print");

      const denied: string[] = [];
      const denyCtx: CommandContext = { ...ctx, stdout: (line) => denied.push(line) };
      await expect(runV06Config(["--config", configPath, "--visibility", "public"], denyCtx))
        .rejects.toThrow(/PUBLIC_CONFIRMATION_REQUIRED/);
      expect(await runV06Config([
        "--config", configPath, "--visibility", "public", "--confirm-public",
      ], ctx)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
