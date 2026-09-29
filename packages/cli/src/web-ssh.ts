/**
 * Web SSH (①): browser terminal into elastic workers, relayed by the admin
 * host. Uses ttyd (mature open-source websocket terminal, 1.7.7) spawned
 * per-lease on loopback slots 7680-7689; Caddy maps
 * https://ecf.kaicreator.com/ws<slot>/* → 127.0.0.1:768<slot>.
 *
 * The worker has NO public IP: the admin host reaches it over the shared VPC
 * at its break-glass ssh port (deterministic per lease; the worker SG allows
 * the server's intranet IP). Auth = the dedicated ecf-web-ssh keypair whose
 * public half is baked into worker images (added on the next bake; see
 * docs/INFRA.md).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { EcfError, sshPortFor } from "@ecf/contracts";
import type { Provider } from "@ecf/contracts";

const SLOTS = 10;
const BASE_PORT = 7680;
const IDLE_MS = 15 * 60_000;
const TTYD = "/usr/local/bin/ttyd";
const KEY = "/etc/ecf/web-ssh-key";

export interface WebSshSession {
  slot: number;
  url: string;
  user: string;
  pass: string;
  expiresAt: string;
}

interface SlotState {
  leaseId: string;
  instanceId: string;
  proc: ReturnType<typeof spawn>;
  timer: NodeJS.Timeout;
  lastUsed: number;
  url: string;
  user: string;
  pass: string;
}

export interface WebSshHandle {
  open(input: { provider: string; region: string; lease_id: string; instance_id: string }): Promise<WebSshSession>;
  list(): { slot: number; lease_id: string; instance_id: string; idleSeconds: number }[];
  close(leaseId: string): void;
}

export interface InstanceProbeResult {
  status: string;
  private_ip: string | null;
  public_ip: string | null;
  interrupt_at: string | null;
  message: string | null;
}

/** Live instance state via the provider (observe) — powers /instances/:id. */
export async function observeInstance(
  provider: Provider,
  region: string,
  leaseId: string,
  resourceId: string,
): Promise<InstanceProbeResult> {
  const observed = await provider.observe({
    lease_id: leaseId,
    tenant: "admin",
    epoch: 1,
    provider: provider.name,
    account: "",
    resource_class: "elastic",
    resource_id: resourceId,
    region,
    zone: null,
    failure_domain: null,
    isolation: "vm",
    enforcement: "both",
    billing: "spot",
    expires_at: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    idle_until: null,
    interruptible: true,
    idempotency_key: `probe:${leaseId}`,
    state: "Active",
    created_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    updated_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    last_error: null,
  });
  return {
    status: observed.status,
    private_ip: observed.private_ip ?? null,
    public_ip: observed.public_ip ?? null,
    interrupt_at: observed.interrupt_at ?? null,
    message: observed.message ?? null,
  };
}

/** Resolve the worker's VPC-internal IP via the provider (observe). */
async function privateIpOf(provider: Provider, region: string, leaseId: string, resourceId: string): Promise<string> {
  const observed = await provider.observe({
    lease_id: leaseId,
    tenant: "admin",
    epoch: 1,
    provider: provider.name,
    account: "",
    resource_class: "elastic",
    resource_id: resourceId,
    region,
    zone: null,
    failure_domain: null,
    isolation: "vm",
    enforcement: "both",
    billing: "spot",
    expires_at: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    idle_until: null,
    interruptible: true,
    idempotency_key: `webssh:${leaseId}`,
    state: "Active",
    created_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    updated_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    last_error: null,
  });
  const ip = observed.private_ip;
  if (!ip) throw new EcfError("provider_error", `实例 ${resourceId} 没有内网 IP（observe 未返回）`);
  return ip;
}

/** Provider-backed instance probe for the /instances/:id detail page (②). */
export interface InstanceProbeHandle {
  observe(input: { provider: string; region: string; lease_id: string; instance_id: string }): Promise<{
    status: string;
    private_ip: string | null;
    public_ip: string | null;
    interrupt_at: string | null;
    message: string | null;
  }>;
}

export function createInstanceProbe(getProvider: (name: string) => Provider | undefined): InstanceProbeHandle {
  return {
    async observe(input) {
      const provider = getProvider(input.provider);
      if (!provider) throw new EcfError("not_found", `provider ${input.provider} 未注册`);
      return observeInstance(provider, input.region, input.lease_id, input.instance_id);
    },
  };
}

export function createWebSsh(getProvider: (name: string) => Provider | undefined, log: (msg: string) => void): WebSshHandle {
  const slots = new Map<number, SlotState>();

  const reap = (slot: number): void => {
    const st = slots.get(slot);
    if (!st) return;
    clearTimeout(st.timer);
    slots.delete(slot);
    try {
      st.proc.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    log(`[web-ssh] slot ${slot} (lease ${st.leaseId}) closed`);
  };

  const touch = (slot: number): void => {
    const st = slots.get(slot);
    if (!st) return;
    st.lastUsed = Date.now();
    clearTimeout(st.timer);
    st.timer = setTimeout(() => reap(slot), IDLE_MS);
  };

  return {
    async open(input) {
      const provider = getProvider(input.provider);
      if (!provider) throw new EcfError("not_found", `provider ${input.provider} 未注册`);
      if (!existsSync(TTYD)) throw new EcfError("not_found", `ttyd 未安装（${TTYD}）——在管理主机上安装 ttyd 1.7.7+`);
      if (!existsSync(KEY)) throw new EcfError("not_found", `web-ssh 密钥缺失（${KEY}）`);
      // Reuse an existing session for the same lease (same credentials).
      for (const [slot, st] of slots) {
        if (st.leaseId === input.lease_id) {
          touch(slot);
          return { slot, url: st.url, user: st.user, pass: st.pass, expiresAt: new Date(st.lastUsed + IDLE_MS).toISOString() };
        }
      }
      const free = [...Array(SLOTS).keys()].find((i) => !slots.has(i));
      if (free === undefined) throw new EcfError("conflict", `网页终端槽位已满（${SLOTS} 个并发会话），稍后重试或先关闭其他会话`);

      const privIp = await privateIpOf(provider, input.region, input.lease_id, input.instance_id);
      const sshPort = sshPortFor(input.lease_id);
      // Auth-by-URL: the random token in the base path IS the credential —
      // no browser basic-auth popup, and Caddy only proxies /ws<slot>-<token>/.
      const token = randomBytes(9).toString("base64url");
      const basePath = `/ws${free}-${token}`;
      const port = BASE_PORT + free;
      const proc = spawn(TTYD, [
        "-p", String(port),
        "-i", "127.0.0.1",
        "-b", basePath,
        "-W",
        "-t", "fontSize=13",
        "ssh",
        "-i", KEY,
        "-p", String(sshPort),
        "-o", "StrictHostKeyChecking=no",
        "-o", "UserKnownHostsFile=/dev/null",
        `-o`, "ConnectTimeout=15",
        `root@${privIp}`,
      ], { stdio: ["ignore", "ignore", "pipe"] });
      proc.stderr?.on("data", (d: Buffer) => log(`[web-ssh] slot ${free}: ${d.toString().trim().slice(0, 200)}`));
      const exited = new Promise<boolean>((resolve) => proc.once("exit", (code) => resolve(code !== null)));
      await new Promise((r) => setTimeout(r, 600));
      if (await Promise.race([exited.then((e) => e), new Promise<boolean>((r) => setTimeout(() => r(false), 300))])) {
        throw new EcfError("provider_error", `ttyd 启动失败（槽位 ${free}）——查看 admin 日志`);
      }
      const st: SlotState = { leaseId: input.lease_id, instanceId: input.instance_id, proc, timer: setTimeout(() => reap(free), IDLE_MS), lastUsed: Date.now(), url: `${basePath}/`, user: "", pass: "" };
      slots.set(free, st);
      log(`[web-ssh] slot ${free} → ${input.instance_id} (${privIp}:${sshPort})`);
      return {
        slot: free,
        url: st.url,
        user: "",
        pass: "",
        expiresAt: new Date(st.lastUsed + IDLE_MS).toISOString(),
      };
    },

    list() {
      const now = Date.now();
      return [...slots.entries()].map(([slot, st]) => ({ slot, lease_id: st.leaseId, instance_id: st.instanceId, idleSeconds: Math.round((now - st.lastUsed) / 1000) }));
    },

    close(leaseId) {
      for (const [slot, st] of slots) if (st.leaseId === leaseId) reap(slot);
    },
  };
}
