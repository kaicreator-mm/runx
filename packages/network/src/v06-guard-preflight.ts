/**
 * CJ6 F01: public edge → existing Cell Guard reachability challenge BEFORE
 * a route is HEALTHY. This proves only the route to the guarded listener,
 * never private Worker health, client authentication or full external E3.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type V06GuardPreflight =
  | { state: "REACHABLE"; observed_guard_identity: string }
  | { state: "UNAVAILABLE"; reason: string };

function allowedPublicOrigin(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.port !== "" ||
        url.pathname !== "/" || url.search !== "" || url.hash !== "" ||
        url.username !== "" || url.password !== "" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9.-]{2,252}$/.test(url.hostname) ||
        url.hostname.endsWith(".local") ||
        url.hostname === "localhost" ||
        !url.hostname.includes(".") ||
        /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) return null;
    return url;
  } catch { return null; }
}
export async function observeV06PublicGuardPreflight(input: {
  /** Trusted operator-owned public TLS front, NOT an HTTP caller field. */
  publicOrigin: string;
  approvedGuardIdentity: string;
  /** The exact operator-approved Exposure ID, not caller-provided routing. */
  exposureId: string;
  /** Same operator-only 32+ character token held by the guarded loopback. */
  operatorSecret: string;
  /** Test-only transport substitute; production use standard fetch. */
  fetcher?: typeof fetch;
  /** Test-only 16-byte random hex challenge; production creates its own. */
  nonce?: string;
}): Promise<V06GuardPreflight> {
  const origin = allowedPublicOrigin(input.publicOrigin);
  if (origin == null ||
      !/^[A-Za-z0-9._-]{1,128}$/.test(input.approvedGuardIdentity) ||
      !/^[A-Za-z0-9._-]{1,128}$/.test(input.exposureId) ||
      input.operatorSecret.length < 32)
    return { state: "UNAVAILABLE", reason: "invalid trusted Gateway identity" };
  const nonce = input.nonce ?? randomBytes(16).toString("hex");
  if (!/^[0-9a-f]{32}$/.test(nonce))
    return { state: "UNAVAILABLE", reason: "invalid challenge" };
  const expected = createHmac("sha256", input.operatorSecret).update(
    "runx-v06-guard-preflight:" + input.approvedGuardIdentity + ":" + input.exposureId + ":" + nonce,
  ).digest();
  try {
    const target = new URL("/e/" + input.exposureId + "/__runx/guard-probe/" + nonce, origin);
    const response = await (input.fetcher ?? fetch)(target.toString(), {
      method: "GET", redirect: "manual", cache: "no-store",
      credentials: "omit", signal: AbortSignal.timeout(3000),
    });
    const proof = response.headers.get("x-runx-guard-preflight");
    await response.body?.cancel().catch(() => {});
    if (response.status !== 200 || response.redirected ||
        proof == null || !/^[0-9a-f]{64}$/.test(proof)) {
      return { state: "UNAVAILABLE", reason: "public Guard did not answer challenge" };
    }
    if (!timingSafeEqual(Buffer.from(proof, "hex"), expected)) {
      return { state: "UNAVAILABLE", reason: "public Guard identity mismatch" };
    }
    return { state: "REACHABLE", observed_guard_identity: input.approvedGuardIdentity };
  } catch {
    return { state: "UNAVAILABLE", reason: "public Gateway unavailable" };
  }
}
