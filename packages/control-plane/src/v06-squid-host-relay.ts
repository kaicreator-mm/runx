/**
 * N01 production Linux regional Squid readback and delivery seam.
 *
 * A generated squid.conf is NOT installed policy. Privileged gateway-host
 * control must apply/reload it, then query the running daemon via localhost
 * cache-manager effective config. A daemon lacking cache-manager access
 * remains unqualified. All command argv are fixed/host-owned; no shell.
 *
 * X01 chooses the actual privileged host and trusted configuration. This
 * module alone does not attest remote gateway identity or real E3.
 */
import { execFile } from "node:child_process";
import type { V06BuildKitRelayReadback } from "./v06-buildkit-host-gate.ts";

export interface V06SquidHostGatewayConfig {
  /** Trusted, locally supplied generated config, never from Job DTO. */
  expectedEffectiveConfig: string;
  managerPort: number;
  declaredAuthorityId: string;
  endpointRef: string;
  sourceIntegrityPolicy: string;
  /** Privileged host-controlled absolute binary path; no request override. */
  squidclientBinary?: string;
}

function canonicalLiveSquidConfig(raw: string): string {
  const value = raw.replace(/\r\n/g, "\n");
  let body = value;
  // squidclient cache-manager may include HTTP status and headers; only a
  // positive 200 response with an exact header/body boundary is acceptable.
  if (value.startsWith("HTTP/")) {
    const marker = value.indexOf("\n\n");
    if (marker < 0 || !/^HTTP\/1\.[01] 200 (?:OK|Success)/i.test(value.slice(0, value.indexOf("\n")))) return "";
    body = value.slice(marker + 2);
  }
  const normalized = body.split("\n").map(s => s.trim())
    .filter(s => s.length > 0 && !s.startsWith("#"));
  // No other manager text, redirects, error pages or injected directives.
  if (normalized.some(s => /^HTTP\/|^Content-Type:|^Server:/i.test(s))) return "";
  return normalized.join("\n");
}

/** Compare observed *effective running daemon* policy, not a config-file name. */
export function verifyV06SquidLiveReadback(expectedText: string, observedText: string): boolean {
  const expected = canonicalLiveSquidConfig(expectedText);
  const observed = canonicalLiveSquidConfig(observedText);
  if (expected.length < 64 || observed.length === 0 || expected !== observed) return false;
  const metadata = expected.indexOf("http_access deny ecf_metadata");
  const denyAll = expected.lastIndexOf("http_access deny all");
  const firstAllow = expected.indexOf("http_access allow ");
  return metadata >= 0 && denyAll > metadata &&
    (firstAllow < 0 || metadata < firstAllow) &&
    !expected.includes("http_access allow all");
}

export function createV06SquidGatewayRelayObserver(config: V06SquidHostGatewayConfig): {
  observeRelay: () => Promise<V06BuildKitRelayReadback | null>;
} {
  const expected = canonicalLiveSquidConfig(config.expectedEffectiveConfig);
  if (expected.length < 64 || !expected.includes("http_access deny ecf_metadata") ||
      !expected.includes("http_access deny all") ||
      expected.includes("http_access allow all") ||
      !Number.isInteger(config.managerPort) || config.managerPort < 1 || config.managerPort > 65535 ||
      !config.declaredAuthorityId || !config.endpointRef || !config.sourceIntegrityPolicy) {
    throw new Error("invalid trusted Squid gateway manager identity or policy");
  }
  const binary = config.squidclientBinary ?? "/usr/bin/squidclient";
  if (!binary.startsWith("/") || binary.includes("..") || binary.includes("\0")) {
    throw new Error("Squid manager binary must be an operator-owned absolute path");
  }
  async function queryLive(): Promise<string | null> {
    return await new Promise(resolve => {
      execFile(binary, ["-h", "127.0.0.1", "-p", String(config.managerPort), "mgr:config"], {
        shell: false, timeout: 4000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
      }, (error, stdout) => {
        if (error != null) { resolve(null); return; }
        resolve(stdout);
      });
    });
  }
  return {
    async observeRelay() {
      const live = await queryLive();
      if (live == null || !verifyV06SquidLiveReadback(expected, live)) return null;
      return {
        observed_authority_id: config.declaredAuthorityId,
        endpoint_ref: config.endpointRef,
        source_integrity_policy: config.sourceIntegrityPolicy,
        installed_destination_policy: true,
        fallback: "none",
      };
    },
  };
}
