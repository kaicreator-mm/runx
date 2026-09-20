/**
 * CLI-local workarounds for cross-package wiring deviations discovered during
 * integration. Each is documented, scoped as narrowly as possible, and must be
 * flagged in the integration report so the owning packages can fix them.
 *
 * W1 — agent log body shape mismatch:
 *   @ecf/node-agent HttpControlPlaneClient.sendLogs posts `{ chunks: [...] }`
 *   but @ecf/control-plane POST /v1/agent/logs parses `req.body` as a BARE
 *   array (`z.array(LogChunkSchema)`). Result: every log batch is rejected
 *   400 and silently dropped by the LogStreamer — job logs never land (breaks
 *   AC1 "logs contain marker" visibility). The wrapper below rewrites the body
 *   on the wire for that single endpoint; everything else passes through.
 *   Remove once node-agent and control-plane agree on the shape.
 */
import type { FetchInitLike, FetchLike, FetchResponseLike } from "@ecf/node-agent";

export function logFixingFetch(base?: FetchLike): FetchLike {
  const realFetch: FetchLike =
    base ?? (globalThis.fetch as unknown as FetchLike);
  return async (url: string, init: FetchInitLike): Promise<FetchResponseLike> => {
    if (url.endsWith("/v1/agent/logs") && typeof init.body === "string" && init.body.startsWith("{")) {
      try {
        const parsed = JSON.parse(init.body) as { chunks?: unknown };
        if (Array.isArray(parsed.chunks)) {
          init = { ...init, body: JSON.stringify(parsed.chunks) };
        }
      } catch {
        /* leave the body as-is; the server surfaces the validation error */
      }
    }
    return realFetch(url, init);
  };
}

/**
 * Install the W1 fix process-wide for `ecf agent` (node-agent's main() builds
 * its own client with the global fetch, so the wrapper has to live there).
 * Job code runs in CHILD processes and is unaffected by this in-process patch.
 */
export function installAgentFetchWorkarounds(): void {
  globalThis.fetch = logFixingFetch() as unknown as typeof globalThis.fetch;
}
