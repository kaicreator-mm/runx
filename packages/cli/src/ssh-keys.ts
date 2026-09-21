/**
 * SshKeyRegistry — multiple break-glass SSH public keys (§10.1) managed from
 * the admin UI, seeded from env, one of them the DEFAULT bound to new elastic
 * instances when a job doesn't pick one.
 *
 * Sources:
 *   - manual keys: admin UI, persisted in the admin store (settings table);
 *   - env keys:    ECF_SSH_PUBLIC_KEY (single, named "default") and
 *                  ECF_SSH_PUBLIC_KEYS (JSON [{name, publicKey, default?}]),
 *                  runtime-only, read-only in the UI.
 * The default preference (by NAME) is persisted so env keys can be defaults.
 *
 * Providers get lazy closures (createSshKeyState) so keys added later in the
 * UI apply to instances created afterwards without any restart.
 */
import { EcfError } from "@ecf/contracts";
import type { AdminStore, SshKeyHandle } from "@ecf/admin";
import type { SshKeyStateSource } from "./compose.ts";

export interface ManagedSshKey {
  name: string;
  publicKey: string;
  source: "manual" | "env";
  isDefault: boolean;
}

const KEYS_SETTING = "sshKeys";
const DEFAULT_SETTING = "sshDefault";

export function parseEnvKeys(env: Record<string, string | undefined>): ManagedSshKey[] {
  const out: ManagedSshKey[] = [];
  if (env.ECF_SSH_PUBLIC_KEY) {
    out.push({ name: "default", publicKey: env.ECF_SSH_PUBLIC_KEY.trim(), source: "env", isDefault: true });
  }
  if (env.ECF_SSH_PUBLIC_KEYS) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.ECF_SSH_PUBLIC_KEYS);
    } catch {
      throw new EcfError("validation", "ECF_SSH_PUBLIC_KEYS 不是合法 JSON（应为 [{name, publicKey, default?}]）");
    }
    if (Array.isArray(parsed)) {
      for (const k of parsed as { name?: unknown; publicKey?: unknown; default?: unknown }[]) {
        if (typeof k.name === "string" && typeof k.publicKey === "string") {
          out.push({ name: k.name, publicKey: k.publicKey.trim(), source: "env", isDefault: k.default === true });
        }
      }
    }
  }
  return out;
}

export class SshKeyRegistry implements SshKeyHandle {
  private readonly store: AdminStore;
  private readonly envKeys: ManagedSshKey[];

  constructor(store: AdminStore, envKeys: ManagedSshKey[] = []) {
    this.store = store;
    this.envKeys = envKeys;
  }

  list(): ManagedSshKey[] {
    const manual = this.readManual();
    const preferredRaw = this.store.getSetting(DEFAULT_SETTING);
    const hasPreference = preferredRaw != null && preferredRaw !== "";
    const all = [...manual.map((k) => ({ ...k, source: "manual" as const })), ...this.envKeys];
    let withDefault = all.map((k) => ({ ...k, isDefault: hasPreference && k.name === preferredRaw }));
    if (!hasPreference && withDefault.length > 0) {
      // No stored preference: fall back to the env-flagged default, then any key.
      const chosen = this.envKeys.find((k) => k.isDefault) ?? withDefault[0];
      if (chosen) withDefault = withDefault.map((k) => ({ ...k, isDefault: k.name === chosen.name }));
    }
    return withDefault;
  }

  async add(name: string, publicKey: string): Promise<void> {
    name = name.trim();
    publicKey = publicKey.trim();
    if (!/^[a-zA-Z0-9_.-]{1,32}$/.test(name)) throw new EcfError("validation", "密钥名只能含字母/数字/_/./-，长度 1-32");
    if (!/^ssh-(ed25519|rsa|dss|ecdsa-[a-z0-9-]+) [A-Za-z0-9+/=]+/.test(publicKey)) {
      throw new EcfError("validation", "不是合法的 OpenSSH 公钥（应以 ssh-ed25519/ssh-rsa/… 开头）");
    }
    const manual = this.readManual();
    if (manual.some((k) => k.name === name) || this.envKeys.some((k) => k.name === name)) {
      throw new EcfError("conflict", `密钥名 ${name} 已存在`);
    }
    manual.push({ name, publicKey });
    this.writeManual(manual);
  }

  async remove(name: string): Promise<void> {
    if (this.envKeys.some((k) => k.name === name)) throw new EcfError("validation", "环境变量密钥不可删除（清理对应环境变量即可）");
    const manual = this.readManual().filter((k) => k.name !== name);
    this.writeManual(manual);
    if (this.store.getSetting(DEFAULT_SETTING) === name) this.store.setSetting(DEFAULT_SETTING, "");
  }

  async setDefault(name: string | null): Promise<void> {
    if (name === null) {
      this.store.setSetting(DEFAULT_SETTING, "");
      return;
    }
    if (!this.list().some((k) => k.name === name)) throw new EcfError("not_found", `密钥 ${name} 不存在`);
    this.store.setSetting(DEFAULT_SETTING, name);
  }

  resolvePublicKey(name?: string): string | undefined {
    const keys = this.list();
    if (name) return keys.find((k) => k.name === name)?.publicKey;
    return keys.find((k) => k.isDefault)?.publicKey;
  }

  /** The provider "current default" closure target. */
  currentDefault(): { name: string; publicKey: string } | undefined {
    const d = this.list().find((k) => k.isDefault);
    return d ? { name: d.name, publicKey: d.publicKey } : undefined;
  }

  private readManual(): { name: string; publicKey: string }[] {
    try {
      const raw = this.store.getSetting(KEYS_SETTING);
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(parsed) ? (parsed as { name: string; publicKey: string }[]).filter((k) => typeof k.name === "string") : [];
    } catch {
      return [];
    }
  }

  private writeManual(keys: { name: string; publicKey: string }[]): void {
    this.store.setSetting(KEYS_SETTING, JSON.stringify(keys));
  }
}

/**
 * Lazy provider-facing closures: bound to a registry AFTER the admin server
 * (and its store) exists, so the composition order stays intact.
 */
export function createSshKeyState(): SshKeyStateSource & { bind(registry: SshKeyRegistry): void } {
  let registry: SshKeyRegistry | undefined;
  return {
    bind(r): void {
      registry = r;
    },
    source(): { name: string; publicKey: string } | undefined {
      return registry?.currentDefault();
    },
    resolve(name: string): string | undefined {
      return registry?.resolvePublicKey(name);
    },
  };
}
