/**
 * CJ7 explicit operator-only bootstrap. Never reads client/MCP inputs, raw
 * shell commands, a JSON backend URL or a secret from ecf.config.json.
 * Bare CLI serve stays disabled; five env values must be provided together.
 */
import { isIP } from "node:net";
import { EcfError } from "@ecf/contracts";
import type { CliConfig } from "./config.ts";

const ENV_KEYS = [
  "ECF_V06_OPERATOR_LOOPBACK_PORT",
  "ECF_V06_OPERATOR_BEARER_SECRET",
  "ECF_V06_APPROVED_TARGET_REF",
  "ECF_V06_APPROVED_TARGET_IPV4",
  "ECF_V06_APPROVED_TARGET_PORT",
] as const;

function allowedPrivateIpv4(value: string): boolean {
  if (isIP(value) !== 4) return false;
  const [a, b] = value.split(".").map(Number);
  return a === 10 || a === 127 ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168);
}
function validPort(value: string | undefined): number | null {
  if (value == null || !/^[1-9][0-9]{0,4}$/.test(value)) return null;
  const port = Number(value);
  return Number.isSafeInteger(port) && port <= 65535 ? port : null;
}
export interface V06OperatorBootstrap {
  port: number;
  approvedPrivateTargetRef: string;
  binding: {
    operator_bearer_secret: string;
    resolveApprovedPrivateTarget: (ref: string) =>
      Promise<{ address: string; port: number } | null>;
  };
}
export function resolveV06OperatorBootstrap(
  config: CliConfig, env: Record<string, string | undefined>,
): V06OperatorBootstrap | null {
  const present = ENV_KEYS.filter(k => env[k] !== undefined);
  if (present.length === 0) return null;
  const values = ENV_KEYS.map(k => env[k]);
  if (present.length !== ENV_KEYS.length ||
      config.v06.ingress.enabled !== true ||
      config.v06.ingress.provider !== "operator_proxy" ||
      config.v06.ingress.approvedCellIngressIdentityRef == null) {
    throw new EcfError("validation",
      "operator loopback requires a complete trusted env profile and enabled operator_proxy ingress");
  }
  const [rawListenPort, secret, approvedRef, address, rawTargetPort] = values;
  const port = validPort(rawListenPort);
  const backendPort = validPort(rawTargetPort);
  if (port == null || backendPort == null ||
      secret == null || secret.length < 32 || secret.trim() !== secret ||
      approvedRef == null || !/^cell-private:[A-Za-z0-9._-]{1,96}$/.test(approvedRef) ||
      address == null || !allowedPrivateIpv4(address)) {
    throw new EcfError("validation", "invalid operator loopback private target or credential metadata");
  }
  // Capture immutable approved operator values; HTTP route payloads can
  // choose only this exact opaque reference, not a host, IP or port.
  const privateRef = approvedRef;
  const backend = Object.freeze({ address, port: backendPort });
  return {
    port,
    approvedPrivateTargetRef: privateRef,
    binding: {
      operator_bearer_secret: secret,
      resolveApprovedPrivateTarget: async ref => ref === privateRef ? backend : null,
    },
  };
}
