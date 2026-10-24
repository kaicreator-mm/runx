/** CQ08: successful HTTP response proves only listener reachability. */
export interface ListenerProbeResult {
  state: "unknown" | "reachable" | "unavailable";
  httpStatus: number | null;
  latencyMs: number | null;
}
export interface ListenerProbeOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}
export async function probeHttpListener(
  endpoint: string | null | undefined,
  options: ListenerProbeOptions = {},
): Promise<ListenerProbeResult> {
  const unknown: ListenerProbeResult = { state: "unknown", httpStatus: null, latencyMs: null };
  const unavailable: ListenerProbeResult = { state: "unavailable", httpStatus: null, latencyMs: null };
  if (endpoint == null || endpoint.trim() === "") return unknown;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
    if (!["http:", "https:"].includes(parsed.protocol) ||
      parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") return unavailable;
  } catch {
    return unavailable;
  }
  const duration = options.timeoutMs ?? 2_500;
  if (!Number.isFinite(duration) || duration < 1 || duration > 60_000) return unavailable;
  const fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const controller = new AbortController();
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_res, reject) => {
    timer = setTimeout(() => {
      reject(new Error("listener request exceeded deadline"));
      controller.abort();
    }, duration);
  });
  try {
    const response = await Promise.race([
      fetchImpl(parsed.href, { method: "GET", signal: controller.signal, redirect: "manual" }),
      deadline,
    ]);
    if (!(response instanceof Response)) return unavailable;
    const latencyMs = Math.max(0, Date.now() - started);
    // Body is not part of reachability proof; release resources without awaiting a stream.
    if (response.body) void response.body.cancel().catch(() => undefined);
    return { state: "reachable", httpStatus: response.status, latencyMs };
  } catch {
    return unavailable;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
