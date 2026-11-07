/**
 * Loopback client for the heartbeat-serving CP's Worker SSH bridge. No Worker
 * Lease, Agent, Host-Key or Grant authority is cached in the MCP process.
 */
import { request } from "node:http";
import { isIP } from "node:net";
import { parseSshEd25519PublicKey, V06SshAccessGrantSchema } from "@ecf/contracts";
import { WORKER_SSH_BRIDGE_PATHS } from "@ecf/control-plane";
import type {
  WorkerSshBridgeIdentity,
  WorkerSshBridgeIssueResult,
} from "@ecf/control-plane";

export interface WorkerSshControlPlaneConfig {
  host: string;
  port: number;
  token: string;
}

export type WorkerSshControlPlaneEnv =
  | { state: "configured"; config: WorkerSshControlPlaneConfig }
  | { state: "absent" }
  | { state: "invalid"; reason: string };

function loopback(host: string): boolean {
  return host === "localhost" || host === "::1" ||
    (isIP(host) === 4 && host.split(".")[0] === "127");
}

/** Parse only trusted process configuration; no MCP argument can select a CP. */
export function parseWorkerSshControlPlaneEnv(
  env: Record<string, string | undefined>,
): WorkerSshControlPlaneEnv {
  const token = env.ECF_WORKER_SSH_CP_TOKEN?.trim() ?? "";
  const rawPort = env.ECF_WORKER_SSH_CP_PORT?.trim() ?? "";
  const host = env.ECF_WORKER_SSH_CP_HOST?.trim() || "127.0.0.1";
  if (token === "" && rawPort === "" && env.ECF_WORKER_SSH_CP_HOST == null) {
    return { state: "absent" };
  }
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
    return { state: "invalid", reason: "ECF_WORKER_SSH_CP_TOKEN must be a protected base64url token" };
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { state: "invalid", reason: "ECF_WORKER_SSH_CP_PORT must be an integer in 1..65535" };
  }
  if (!loopback(host)) {
    return { state: "invalid", reason: "ECF_WORKER_SSH_CP_HOST must be a loopback address" };
  }
  return { state: "configured", config: { host, port, token } };
}

function unavailable(reason: string): { state: "UNAVAILABLE"; reason: string } {
  return { state: "UNAVAILABLE", reason };
}

async function requestJson(
  config: WorkerSshControlPlaneConfig,
  method: "GET" | "POST",
  path: string,
  body?: { lease_id: string },
): Promise<unknown> {
  return await new Promise<unknown>((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = request({
      host: config.host,
      port: config.port,
      path,
      method,
      headers: {
        authorization: `Bearer ${config.token}`,
        accept: "application/json",
        ...(payload == null ? {} : {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        }),
      },
    }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        raw += chunk;
        if (Buffer.byteLength(raw, "utf8") > 64 * 1024) {
          req.destroy(new Error("Worker SSH CP response too large"));
        }
      });
      res.on("end", () => {
        if (res.statusCode !== 200) {
          reject(new Error("Worker SSH CP request refused"));
          return;
        }
        try { resolve(JSON.parse(raw)); }
        catch { reject(new Error("Worker SSH CP response is invalid")); }
      });
    });
    req.setTimeout(1500, () => req.destroy(new Error("Worker SSH CP request timed out")));
    req.once("error", reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}

function validIdentity(value: unknown): value is WorkerSshBridgeIdentity {
  if (!exactKeys(value, [
    "state", "effective_tenant", "deployment_id", "gateway_id",
    "gateway_key_fingerprint", "gateway_host_public_key", "client_gateway_key_fingerprint",
  ])) return false;
  const v = value as Record<string, unknown>;
  if (v.state !== "IDENTITY" || typeof v.effective_tenant !== "string" ||
      v.effective_tenant.trim() === "" || typeof v.deployment_id !== "string" ||
      v.deployment_id.trim() === "" || typeof v.gateway_id !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v.gateway_id) ||
      typeof v.gateway_key_fingerprint !== "string" ||
      typeof v.gateway_host_public_key !== "string" ||
      typeof v.client_gateway_key_fingerprint !== "string" ||
      !/^SHA256:[A-Za-z0-9+/]{43}$/.test(v.client_gateway_key_fingerprint)) return false;
  const gateway = parseSshEd25519PublicKey(v.gateway_host_public_key);
  return gateway != null && gateway.fingerprint === v.gateway_key_fingerprint;
}

function validIssue(value: unknown): value is WorkerSshBridgeIssueResult {
  if (!exactKeys(value, ["state", "reason"]) && !exactKeys(value, ["state", "grant", "worker_host_key"])) {
    return false;
  }
  const v = value as Record<string, unknown>;
  if (v.state === "DENIED" || v.state === "UNAVAILABLE") {
    return exactKeys(v, ["state", "reason"]) && typeof v.reason === "string" && v.reason.length <= 512;
  }
  if (v.state !== "ISSUED" || !exactKeys(v, ["state", "grant", "worker_host_key"])) return false;
  const grant = V06SshAccessGrantSchema.safeParse(v.grant);
  if (!grant.success || !exactKeys(v.worker_host_key, [
    "agent_id", "lease_id", "epoch", "host_key_public", "fingerprint", "reported_at",
  ])) return false;
  const host = v.worker_host_key as Record<string, unknown>;
  if (host.lease_id !== grant.data.lease_id || host.epoch !== grant.data.epoch ||
      host.agent_id !== grant.data.agent_incarnation_id ||
      host.fingerprint !== grant.data.target_host_key_fingerprint ||
      typeof host.host_key_public !== "string" || typeof host.reported_at !== "string" ||
      !Number.isFinite(Date.parse(host.reported_at))) return false;
  const publicKey = parseSshEd25519PublicKey(host.host_key_public);
  return publicKey != null && publicKey.fingerprint === host.fingerprint;
}

export interface WorkerSshControlPlaneClient {
  identity(): Promise<WorkerSshBridgeIdentity | ReturnType<typeof unavailable>>;
  issue(leaseId: string): Promise<WorkerSshBridgeIssueResult>;
}

export function createWorkerSshClient(
  config: WorkerSshControlPlaneConfig,
): WorkerSshControlPlaneClient {
  if (!loopback(config.host) || !Number.isInteger(config.port) || config.port < 1 ||
      config.port > 65535 || !/^[A-Za-z0-9_-]{32,256}$/.test(config.token)) {
    throw new Error("invalid Worker SSH CP client configuration");
  }
  return {
    async identity() {
      try {
        const result = await requestJson(config, "GET", WORKER_SSH_BRIDGE_PATHS.identity);
        return validIdentity(result) ? result : unavailable("Worker SSH CP identity response is invalid");
      } catch {
        return unavailable("Worker SSH CP is unavailable");
      }
    },
    async issue(leaseId) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(leaseId)) {
        return { state: "DENIED", reason: "invalid worker lease reference" };
      }
      try {
        const result = await requestJson(config, "POST", WORKER_SSH_BRIDGE_PATHS.issue, { lease_id: leaseId });
        return validIssue(result) ? result : unavailable("Worker SSH CP grant response is invalid");
      } catch {
        return unavailable("Worker SSH CP is unavailable");
      }
    },
  };
}
