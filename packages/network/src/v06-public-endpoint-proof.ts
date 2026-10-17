/**
 * CJ6 F04: bounded observation of OPERATOR-APPROVED external HTTPS route.
 *
 * This is positive endpoint evidence, NOT ingress installation or proof of
 * a specific Client/Worker without the corresponding private app challenge.
 * Only trusted operator composition may supply URL & expected response SHA.
 * One independent public-client E3 remains mandatory for Release.
 */
import { createHash } from "node:crypto";
import { V06ExposureRoutePlanSchema } from "../../contracts/src/v06-service.ts";

export type V06PublicEndpointProof =
  | { state: "OBSERVED"; endpoint: string; route_generation: number }
  | { state: "UNAVAILABLE"; reason: string };

export async function observeV06ApprovedPublicEndpoint(input: {
  route: unknown;
  /** Pinned from trusted operator ownership, NOT caller-controlled URL. */
  endpoint: string;
  /** Expected static bytes SHA256 for one bounded app health path. */
  expected_body_sha256: string;
  /** External HTTPS GET, no redirects or auth tokens. */
  fetcher?: typeof fetch;
  now: () => string;
}): Promise<V06PublicEndpointProof> {
  const route = V06ExposureRoutePlanSchema.safeParse(input.route);
  if (!route.success) return { state: "UNAVAILABLE", reason: "invalid route" };
  const r = route.data;
  if (r.protocol !== "https" || !/^[a-f0-9]{64}$/.test(input.expected_body_sha256) ||
      !Number.isFinite(Date.parse(input.now())) ||
      Date.parse(input.now()) >= Date.parse(r.expires_at)) {
    return { state: "UNAVAILABLE", reason: "invalid public verification policy" };
  }
  let endpoint: URL;
  try { endpoint = new URL(input.endpoint); }
  catch { return { state: "UNAVAILABLE", reason: "invalid operator endpoint" }; }
  if (endpoint.protocol !== "https:" || endpoint.port !== "" ||
      endpoint.username !== "" || endpoint.password !== "" ||
      endpoint.search !== "" || endpoint.hash !== "" ||
      !/^[A-Za-z0-9.-]{4,253}$/.test(endpoint.hostname) ||
      !endpoint.hostname.includes(".") ||
      endpoint.hostname === "localhost" ||
      /^(\d{1,3}\.){3}\d{1,3}$/.test(endpoint.hostname) ||
      endpoint.hostname.endsWith(".local") ||
      !endpoint.pathname.startsWith("/e/" + encodeURIComponent(r.exposure_id) + "/") ||
      endpoint.pathname.length > 256 ||
      endpoint.pathname.includes("..")) {
    return { state: "UNAVAILABLE", reason: "endpoint not a public HTTPS Exposure path" };
  }
  try {
    const response = await (input.fetcher ?? fetch)(endpoint.toString(), {
      method: "GET", redirect: "manual", cache: "no-store",
      credentials: "omit", signal: AbortSignal.timeout(3000),
    });
    if (response.status !== 200 || response.redirected ||
        (response.headers.get("content-length") != null &&
         Number(response.headers.get("content-length")) > 8192)) {
      await response.body?.cancel().catch(() => {});
      return { state: "UNAVAILABLE", reason: "unhealthy external response" };
    }
    const reader = response.body?.getReader();
    if (reader == null) return { state: "UNAVAILABLE", reason: "empty endpoint response" };
    const hash = createHash("sha256");
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 8192) {
          await reader.cancel().catch(() => {});
          return { state: "UNAVAILABLE", reason: "endpoint response too large" };
        }
        hash.update(part.value);
      }
    } finally { reader.releaseLock(); }
    if (hash.digest("hex") !== input.expected_body_sha256) {
      return { state: "UNAVAILABLE", reason: "endpoint content does not match approved challenge" };
    }
    return { state: "OBSERVED", endpoint: endpoint.toString(), route_generation: r.route_generation };
  } catch {
    return { state: "UNAVAILABLE", reason: "public endpoint not observed" };
  }
}
