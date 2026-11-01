/**
 * WIR001 CLI composition wiring tests (K1/K3, #128): buildSystem constructs
 * the environment domain through the S5 composition path, maps the new Q3
 * config groups onto the control-plane config, surfaces the fail-closed
 * matrix as warnings, and keeps the legacy Job path operational on the same
 * assembled system (F3/F4 companion at the unit level; the full end-to-end
 * regression is the evidence smoke).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildSystem, controlPlaneConfig } from "../src/compose.ts";
import { capabilityReason, SqliteSingleActiveError, SqliteStore } from "@ecf/control-plane";
import { loadConfig } from "../src/config.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "wir001-cli-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function testConfig(overrides: Record<string, unknown> = {}) {
  const dir = tempDir();
  const { config } = loadConfig("", { ECF_DB_PATH: path.join(dir, "ecf.sqlite") }, overrides);
  return config;
}

describe("W01-TENANT-SOURCE: config provenance participates in effective-tenant freshness", () => {
  it("does not mint fresh-default for a real config-file source whose DB is merely absent", async () => {
    const dir = tempDir();
    const configPath = path.join(dir, "ecf.config.json");
    const dbPath = path.join(dir, "not-created-yet.sqlite");
    writeFileSync(configPath, JSON.stringify({ deployment: "dev", dbPath }));

    const { config, source } = loadConfig(configPath, {}, {});
    expect(source).toBe(configPath);

    // Same values, different trusted provenance: source-less can qualify as
    // fresh-default, a real config file may not.
    expect(controlPlaneConfig(config, null).effectiveTenant).toBe("default");
    expect(controlPlaneConfig(config, source).effectiveTenant).toBeNull();

    const system = buildSystem(config, {
      dev: true,
      env: {},
      configSource: source,
    });
    try {
      expect(system.cp.config.effectiveTenant).toBeNull();
    } finally {
      await system.dispose();
    }
  });

  it("an explicit tenant remains authoritative even when config came from a file", () => {
    const dir = tempDir();
    const configPath = path.join(dir, "ecf.config.json");
    writeFileSync(configPath, JSON.stringify({
      deployment: "dev",
      tenant: "tenant-from-config",
      dbPath: path.join(dir, "db.sqlite"),
    }));
    const { config, source } = loadConfig(configPath, {}, {});
    expect(controlPlaneConfig(config, source).effectiveTenant).toBe("tenant-from-config");
  });
});

describe("WIR001 CLI composition (S5)", () => {
  it("WIR001-P1 wiring: buildSystem composes the environment domain and the API002 gateway on the assembled CP", async () => {
    const system = buildSystem(testConfig(), { dev: true, env: {} });
    expect(system.cp.environmentAgents).not.toBeNull();
    expect(system.cp.environmentDomain).not.toBeNull();
    expect(system.cp.environmentDomain!.applicationGateway).toBeDefined();
    // Legacy surface unchanged.
    expect(system.cp.api).toBeDefined();
    await system.dispose();
  });

  it("WIR001-K1: disabled capabilities surface as composition warnings with their exact reasons", async () => {
    const warnings: string[] = [];
    const system = buildSystem(testConfig(), { dev: true, env: {}, warn: (m) => warnings.push(m) });
    const status = system.cp.environmentDomain!.capabilityStatus;
    expect(capabilityReason(status.build)).toBe("build_backend_unconfigured");
    expect(warnings.some((w) => w.includes("environment capability disabled: build (build_backend_unconfigured)"))).toBe(true);
    expect(warnings.some((w) => w.includes("gate_intent (gate_intent_unconfigured)"))).toBe(true);
    expect(warnings.some((w) => w.includes("principal_channel (principal_channel_unconfigured)"))).toBe(true);
    await system.dispose();
  });

  it("WIR001-Q3: the new config groups map explicitly onto the control-plane config", () => {
    const config = testConfig({
      principalChannel: { secret: "cli-shared-test-secret" },
      environments: { enabled: true },
      build: { adapter: { capability: { backend_id: "b", backend_version: "1", frontend: "dockerfile.v1", secret_references: false, supported_platforms: ["linux/amd64"] }, builder_name: "x", registry: { endpoint: "http://127.0.0.1:5000", namespace: "a/b", credentials_ref: null }, quotas: { max_context_bytes: 1, max_context_members: 1 }, staging_root: "s", log_dir: "l", timeouts: { build_ms: 1, verify_ms: 1 } } },
    });
    const raw = controlPlaneConfig(config);
    expect((raw.principalChannel as { secret?: string }).secret).toBe("cli-shared-test-secret");
    expect((raw.environments as { enabled?: boolean }).enabled).toBe(true);
    expect(raw.build).toEqual(config.build);
    // Gate stays absent unless explicitly configured (ungated legacy default).
    expect("gate" in raw).toBe(false);
  });

  it("WIR001-Q3 env: ECF_APPLICATION_ASSERTION_SECRET maps onto the principal channel", () => {
    const dir = tempDir();
    const { config } = loadConfig(
      "",
      {
        ECF_DB_PATH: path.join(dir, "ecf.sqlite"),
        ECF_APPLICATION_ASSERTION_SECRET: "env-shared-test-secret",
        ECF_APPLICATION_ASSERTION_KEY_ID: "custom-key",
      },
      {},
    );
    expect(config.principalChannel?.secret).toBe("env-shared-test-secret");
    expect(config.principalChannel?.keyId).toBe("custom-key");
    const raw = controlPlaneConfig(config);
    expect(raw.principalChannel).toEqual({ secret: "env-shared-test-secret", keyId: "custom-key" });
  });

  it("WIR001-Q3 gate: an explicit gate config maps through to the CP config", () => {
    const gate = { resolverIps: ["10.2.0.2"], enforcerId: "e1", enforcerRevision: "r1" };
    const raw = controlPlaneConfig(testConfig({ gate }));
    expect(raw.gate).toEqual(gate);
  });
});

// B01 (#635/#646): standalone admin composes provider-backed capabilities on
// an explicit inert memory-store CP while the real CP owns the live file lock
// in another process. The single-active boundary itself stays intact.
describe("B01 inertCpMemoryStore: standalone admin composition never contends the live single-active lock", () => {
  it("pins the composed CP store to an explicit inert :memory: DB and preserves the trusted effective tenant", async () => {
    const config = testConfig();
    const system = buildSystem(config, { env: {}, inertCpMemoryStore: true });
    try {
      expect(system.cp.config.dbPath).toBe(":memory:");
      // The inert CP carries the SAME trusted config provenance — the admin's
      // tenant pinning never regresses to unconfigured.
      expect(system.cp.config.effectiveTenant).toBe("default");
      expect(system.config.dbPath).toBe(config.dbPath);
    } finally {
      await system.dispose();
    }
  });

  it("a genuinely held live single-active lock refuses the live composition but not the inert one", async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, "ecf.sqlite");
    const config = loadConfig("", { ECF_DB_PATH: dbPath }, {}).config;
    // The real CP's store class holds the exclusive file lock for the whole
    // connection lifetime — exactly what `ecf serve` owns in production.
    const holder = new SqliteStore(dbPath);
    try {
      // Old live composition on the same config: refused at Store admission
      // (this is the #635 production failure, kept as the boundary oracle).
      expect(() => buildSystem(config, { env: {} })).toThrow(SqliteSingleActiveError);
      // Inert composition on the SAME config: no live lock is acquired, so
      // same-config CP + Admin coexistence succeeds.
      const system = buildSystem(config, { env: {}, inertCpMemoryStore: true });
      try {
        expect(system.cp.config.dbPath).toBe(":memory:");
      } finally {
        await system.dispose();
      }
    } finally {
      holder.close();
    }
  });

  it("the single-active boundary stays intact: a second real store on the same DB is still refused", () => {
    const dir = tempDir();
    const dbPath = path.join(dir, "ecf.sqlite");
    const first = new SqliteStore(dbPath);
    try {
      expect(() => new SqliteStore(dbPath)).toThrow(SqliteSingleActiveError);
    } finally {
      first.close();
    }
  });
});
