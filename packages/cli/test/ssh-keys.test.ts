/**
 * SshKeyRegistry: manual keys persisted in the admin store, env keys merged
 * read-only, exactly one default (persisted by name so env keys can be it).
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminStore } from "@ecf/admin";
import { parseEnvKeys, SshKeyRegistry, createSshKeyState } from "../src/ssh-keys.ts";

const K1 = "ssh-ed25519 AAAAC1 k1@host";
const K2 = "ssh-ed25519 AAAAC2 k2@host";

let dir: string;
let store: AdminStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ecf-sshkeys-"));
  store = new AdminStore(join(dir, "a.sqlite"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("parseEnvKeys", () => {
  it("reads the single legacy var and the JSON array var", () => {
    const keys = parseEnvKeys({
      ECF_SSH_PUBLIC_KEY: K1,
      ECF_SSH_PUBLIC_KEYS: JSON.stringify([{ name: "ci", publicKey: K2, default: true }]),
    });
    expect(keys).toEqual([
      { name: "default", publicKey: K1, source: "env", isDefault: true },
      { name: "ci", publicKey: K2, source: "env", isDefault: true },
    ]);
  });
});

describe("SshKeyRegistry", () => {
  it("adds manual keys, persists, and switches the default (env keys can be default)", async () => {
    const reg = new SshKeyRegistry(store, [{ name: "env-key", publicKey: K1, source: "env", isDefault: false }]);
    await reg.add("ops", K2);
    await reg.setDefault("env-key");
    let list = reg.list();
    expect(list.map((k) => k.name)).toEqual(["ops", "env-key"]);
    expect(list.find((k) => k.name === "env-key")?.isDefault).toBe(true);
    expect(reg.resolvePublicKey()).toBe(K1);
    expect(reg.resolvePublicKey("ops")).toBe(K2);

    // survives a restart (persisted in the admin store; env keys re-seeded from env)
    const reg2 = new SshKeyRegistry(store, [{ name: "env-key", publicKey: K1, source: "env", isDefault: false }]);
    list = reg2.list();
    expect(list.find((k) => k.name === "env-key")?.isDefault).toBe(true); // name-based preference
    expect(list.find((k) => k.name === "ops")).toBeDefined();
  });

  it("rejects bad names/keys, duplicates; env keys cannot be deleted", async () => {
    const reg = new SshKeyRegistry(store, [{ name: "env-key", publicKey: K1, source: "env", isDefault: false }]);
    await expect(reg.add("bad name!", K2)).rejects.toThrow(/密钥名/);
    await expect(reg.add("k", "not-a-key")).rejects.toThrow(/OpenSSH/);
    await expect(reg.add("env-key", K2)).rejects.toThrow(/已存在/);
    await expect(reg.remove("env-key")).rejects.toThrow(/环境变量密钥/);
  });

  it("first env-flagged default wins when no preference is stored", async () => {
    const reg = new SshKeyRegistry(store, [
      { name: "a", publicKey: K1, source: "env", isDefault: false },
      { name: "b", publicKey: K2, source: "env", isDefault: true },
    ]);
    expect(reg.resolvePublicKey()).toBe(K2);
    expect(reg.currentDefault()?.name).toBe("b");
  });

  it("createSshKeyState closures see a registry bound later (provider wiring)", () => {
    const state = createSshKeyState();
    expect(state.source()).toBeUndefined();
    state.bind(new SshKeyRegistry(store, [{ name: "x", publicKey: K1, source: "env", isDefault: true }]));
    expect(state.source()?.publicKey).toBe(K1);
    expect(state.resolve("x")).toBe(K1);
    expect(state.resolve("nope")).toBeUndefined();
  });
});
