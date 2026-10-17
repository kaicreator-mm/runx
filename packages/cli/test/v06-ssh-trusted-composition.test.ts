import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { buildSystem } from "../src/compose.ts";

describe("SSH S1 trusted composition (no user-config fallback)", () => {
  it("keeps SSH admission completely disabled on ordinary legacy serve", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-ssh-disabled-"));
    try {
      const { config } = loadConfig("", { ECF_DB_PATH: join(dir, "ecf.sqlite") });
      const system = buildSystem(config, { dev: true, env: {} });
      try {
        expect(system.cp.v06SshGrantService).toBeNull();
      } finally { await system.dispose(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects even a trusted callback unless a v0.6 deployment domain exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-ssh-declined-"));
    try {
      const { config } = loadConfig("", { ECF_DB_PATH: join(dir, "ecf.sqlite") });
      const resolver = vi.fn(async () => null);
      expect(() => buildSystem(config, {
        dev: true, env: {},
        v06SshGateway: {
          gateway: { id: "gateway-a", host_key_fingerprint: "SHA256:" + "a".repeat(43) },
          resolver: { resolveTarget: resolver },
          canAccessInstance: async () => true,
          isClientGatewayKeyApproved: async () => true,
          isPrincipalCurrent: async () => true,
        },
      })).toThrow(/SSH Gateway requires proven deployment tenant/);
      expect(resolver).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
