/**
 * C01 (v0.6.3, #648): CLI cell configuration contract (AD-1).
 *
 * Covers the CLI-owned slice only: the strict `cell` group parses once
 * through the contracts CellProfileSchema (unknown fields, camel/snake
 * drift, loopback gRPC, missing cloud subnet/SG, incompatible topology and
 * untrusted secret material are rejected fail-closed with redacted
 * diagnostics), and the supported legacy woodpecker/network fields migrate
 * deterministically via migrateLegacyCellConfig. No cloud, no external
 * network.
 */
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import {
  cellProfileFromConfig,
  loadConfig,
  migrateLegacyCellConfig,
  type LegacyCellMigrationHints,
} from "../src/config.ts";

const DIGEST = `sha256:${"3f7a1c9e5b2d8f60a4c1e7b9d2f8046a5c3e1b7d9f20468a5c3e1b7d9f204680"}`;
const IMAGE_REF = `registry.internal/ecf/agent@${DIGEST}`;

function validCellGroup(): Record<string, unknown> {
  return {
    cellId: "cell-1",
    provider: "aliyun",
    topology: { region: "cn-beijing", vSwitchId: "vsw-123", securityGroupId: "sg-456" },
    workers: { imageRef: IMAGE_REF },
    runtime: {
      grpcEndpoint: "cell-1.cell.internal:8787",
      agentImageRef: IMAGE_REF,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
  };
}

function legacyHints(): LegacyCellMigrationHints {
  return {
    cellId: "cell-1",
    provider: "aliyun",
    imageRef: IMAGE_REF,
    grpcEndpoint: "cell-1.cell.internal:8787",
    agentImageRef: IMAGE_REF,
    agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    topology: { region: "cn-beijing", vSwitchId: "vsw-123", securityGroupId: "sg-456" },
  };
}

interface LoadFailure {
  code: string;
  message: string;
}

function expectLoadRejection(overrides: Record<string, unknown>, ...messageFragments: string[]): LoadFailure {
  expect(() => loadConfig("", {}, overrides)).toThrow(EcfError);
  try {
    loadConfig("", {}, overrides);
  } catch (err) {
    const ecf = err as EcfError;
    expect(ecf.code).toBe("validation");
    for (const fragment of messageFragments) {
      expect(ecf.message).toContain(fragment);
    }
    return { code: ecf.code, message: ecf.message };
  }
  throw new Error("expected loadConfig to reject");
}

describe("CLI cell config — strict parse once (C01)", () => {
  it("absent cell group leaves the config untouched", () => {
    const { config } = loadConfig("", {}, {});
    expect(config.cell).toBeUndefined();
    expect(cellProfileFromConfig(config)).toBeNull();
  });

  it("valid cell group parses once into the effective profile", () => {
    const { config } = loadConfig("", {}, { cell: validCellGroup() });
    expect(config.cell?.cellId).toBe("cell-1");
    expect(config.cell?.topology.vSwitchId).toBe("vsw-123");
    expect(config.cell?.scaling.maxAgents).toBe(1);
    expect(cellProfileFromConfig(config)?.cellId).toBe("cell-1");
  });

  it("rejects unknown fields in the cell group instead of stripping them", () => {
    const overrides = { cell: { ...validCellGroup(), bogusField: true } };
    const failure = expectLoadRejection(overrides, "bogusField");
    expect(failure.message).toContain("invalid ecf config");
  });

  it("rejects camel/snake drift inside the cell group", () => {
    const cell = validCellGroup();
    (cell.workers as Record<string, unknown>).resources = { cpuCount: 2, memoryGib: 4, memory_gib: 4 };
    expectLoadRejection({ cell }, "memory_gib");
  });

  it("rejects loopback gRPC endpoints", () => {
    for (const endpoint of ["127.0.0.1:8787", "localhost:8787"]) {
      const cell = validCellGroup();
      (cell.runtime as Record<string, unknown>).grpcEndpoint = endpoint;
      const failure = expectLoadRejection({ cell }, "grpcEndpoint");
      expect(failure.message).toContain("loopback");
    }
  });

  it("rejects cloud cells missing subnet or security group", () => {
    const cell = validCellGroup();
    (cell.topology as Record<string, unknown>) = { region: "cn-beijing" };
    const failure = expectLoadRejection({ cell }, "vSwitchId", "subnet");
    expect(failure.message).toContain("security group");
  });

  it("rejects incompatible topology: publicIp cannot widen none/internal", () => {
    const cell = validCellGroup();
    (cell.topology as Record<string, unknown>).publicIp = true;
    (cell.topology as Record<string, unknown>).egressClass = "internal";
    expectLoadRejection({ cell }, "publicIp", "cannot widen");
  });

  it("rejects untrusted SecretRef material with a redacted diagnostic", () => {
    const cell = validCellGroup();
    (cell.runtime as Record<string, unknown>).agentSecretRef = { kind: "env", ref: "ECF_AGENT_SECRET=hunter2" };
    const failure = expectLoadRejection({ cell }, "bare environment variable name");
    expect(failure.message).not.toContain("hunter2");
  });
});

describe("migrateLegacyCellConfig — deterministic legacy migration (C01)", () => {
  const legacy = {
    woodpecker: {
      minAgents: 1,
      maxAgents: 4,
      idleTimeoutSeconds: 120,
      leaseTtlSeconds: 600,
      scaleIntervalMs: 5000,
      egressClass: "registries",
      agentResources: { cpu: 2, memory_gib: 8 },
      env: { WOODPECKER_LABELS: "cell=cell-1" },
      // Legacy-scoped keys the migration intentionally does not carry over:
      token: "not-migrated",
      serverUrl: "https://ci.example.test",
    },
    network: { publicIp: true },
  };

  it("maps supported legacy fields deterministically (snake memory_gib → memoryGib)", () => {
    const first = migrateLegacyCellConfig(legacy, legacyHints());
    const second = migrateLegacyCellConfig(legacy, legacyHints());
    expect(second).toEqual(first);
    expect(first.profile.scaling.minAgents).toBe(1);
    expect(first.profile.scaling.maxAgents).toBe(4);
    expect(first.profile.scaling.leaseTtlSeconds).toBe(600);
    expect(first.profile.workers.resources).toEqual({ cpuCount: 2, memoryGib: 8 });
    expect(first.profile.topology.publicIp).toBe(true);
    expect(first.profile.topology.egressClass).toBe("registries");
    expect(first.profile.runtime.agentSecretRef).toEqual({ kind: "env", ref: "ECF_AGENT_SECRET" });
    expect(first.warnings).toContain("migrated legacy woodpecker.agentResources into the cell profile");
    expect(first.warnings).toContain("migrated legacy woodpecker.env into the cell profile");
    expect(first.warnings).toContain("migrated legacy network.publicIp into the cell topology");
    // The migrated profile satisfies the strict contract as-is.
    expect(() => loadConfig("", {}, { cell: first.profile })).not.toThrow();
  });

  it("survives serialize/reload with a stable effective profile", () => {
    const migrated = migrateLegacyCellConfig(legacy, legacyHints());
    const reloaded = loadConfig("", {}, JSON.parse(JSON.stringify({ cell: migrated.profile })));
    expect(reloaded.config.cell).toEqual(migrated.profile);
  });

  it("migrated profile validates through loadConfig and the warnings stay redacted", () => {
    const migrated = migrateLegacyCellConfig(legacy, legacyHints());
    expect(migrated.warnings.length).toBeGreaterThan(0);
    expect(migrated.warnings.join("\n")).not.toContain("not-migrated");
    expect(migrated.warnings.join("\n")).not.toContain("ci.example.test");
  });

  it("rejects unknown legacy keys instead of silently stripping them", () => {
    expect(() =>
      migrateLegacyCellConfig({ woodpecker: { ...legacy.woodpecker, agentFoo: 1 } }, legacyHints()),
    ).toThrow(EcfError);
    expect(() => migrateLegacyCellConfig({ network: { vSwitchId: "vsw-123" } }, legacyHints())).toThrow(/unknown to cell migration/);
  });

  it("rejects the camel twin of the legacy snake key (camel/snake drift)", () => {
    const drifted = {
      woodpecker: {
        ...legacy.woodpecker,
        agentResources: { cpu: 2, memory_gib: 8, memoryGib: 8 },
      },
    };
    expect(() => migrateLegacyCellConfig(drifted, legacyHints())).toThrow(/camel\/snake drift/);
  });

  it("cloud migration without structural topology hints fails loudly (no invented subnet/SG)", () => {
    const hints = legacyHints();
    delete hints.topology;
    expect(() => migrateLegacyCellConfig(legacy, hints)).toThrow(/subnet/);
  });

  it("migrating an empty legacy group still yields a valid defaulted profile", () => {
    const migrated = migrateLegacyCellConfig({}, legacyHints());
    expect(migrated.profile.scaling.maxAgents).toBe(1);
    expect(migrated.profile.workers.resources.cpuCount).toBe(2);
    expect(migrated.warnings).toEqual([]);
  });
});
