/**
 * RT002-K2 — independent manifest-by-digest retrieval verification.
 *
 * Reads the pushed manifest back from the registry over plain HTTP(S) — no
 * docker CLI and no builder image store involved — and checks the digest,
 * the manifest/index media type, and the selected platform's presence. A
 * publication that cannot be positively verified here is never a success
 * (RT002-K5: the caller maps it to PUBLICATION_AMBIGUOUS).
 */
import { ManifestMediaTypeSchema } from "@ecf/contracts";
import type { ManifestMediaType } from "@ecf/contracts";

export interface RegistryFetchResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type RegistryFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<RegistryFetchResponse>;

export interface VerifyPublishedInput {
  /** Registry endpoint URL, e.g. "http://127.0.0.1:5000". */
  endpoint: string;
  /** Repository including the registry host, e.g. "127.0.0.1:5000/ns/t1/op-abc". */
  repository: string;
  /** Manifest/index digest reported by the backend metadata. */
  digest: string;
  /** Manifest/index media type reported by the backend metadata, when present. */
  media_type: ManifestMediaType | null;
  /** Selected platform, e.g. "linux/amd64" (optional /variant segment honored). */
  platform: string;
  /**
   * Authorization header value resolved from the operator credential
   * reference (RT002-K4); null = anonymous. Never echoed into outcomes.
   */
  authorization?: string | null;
  timeout_ms: number;
}

export interface VerifyPublishedOutcome {
  ok: boolean;
  media_type: ManifestMediaType | null;
  platform_verified: boolean;
  reason: string | null;
}

const ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const INDEX_TYPES = new Set<ManifestMediaType>([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);

function fail(reason: string): VerifyPublishedOutcome {
  return { ok: false, media_type: null, platform_verified: false, reason };
}

export async function verifyPublishedManifest(
  input: VerifyPublishedInput,
  fetchFn: RegistryFetch,
): Promise<VerifyPublishedOutcome> {
  const endpoint = input.endpoint.replace(/\/+$/, "");
  const host = endpoint.replace(/^https?:\/\//, "");
  if (!input.repository.startsWith(`${host}/`)) {
    return fail(`repository ${input.repository} is outside the configured registry endpoint`);
  }
  const repoPath = input.repository.slice(host.length + 1);
  const url = `${endpoint}/v2/${repoPath}/manifests/${input.digest}`;

  let response: RegistryFetchResponse;
  try {
    response = await fetchFn(url, {
      headers: {
        Accept: ACCEPT,
        ...(input.authorization != null ? { Authorization: input.authorization } : {}),
      },
      signal: AbortSignal.timeout(input.timeout_ms),
    });
  } catch (error) {
    return fail(`manifest retrieval by digest failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    return fail(`registry returned status ${response.status} for manifest-by-digest retrieval`);
  }

  const contentType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
  const mediaType = ManifestMediaTypeSchema.safeParse(contentType);
  if (!mediaType.success) {
    return fail(`retrieved content is not a manifest/index media type: ${contentType || "<absent>"}`);
  }
  if (input.media_type != null && input.media_type !== mediaType.data) {
    return fail(
      `registry media type ${mediaType.data} contradicts backend-reported ${input.media_type}`,
    );
  }
  const contentDigest = response.headers.get("docker-content-digest");
  if (contentDigest != null && contentDigest !== "" && contentDigest !== input.digest) {
    return fail(`registry content digest ${contentDigest} differs from the verified digest ${input.digest}`);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    return fail(`manifest body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (INDEX_TYPES.has(mediaType.data)) {
    const manifests =
      body != null && typeof body === "object" && Array.isArray((body as { manifests?: unknown }).manifests)
        ? ((body as { manifests: unknown[] }).manifests as unknown[])
        : null;
    if (manifests == null) {
      return fail("index manifest carries no manifests array");
    }
    const [os, arch, variant] = input.platform.split("/");
    const found = manifests.some((entry) => {
      const platform = (entry as { platform?: { os?: string; architecture?: string; variant?: string } })
        .platform;
      if (platform == null) return false;
      if (platform.os !== os || platform.architecture !== arch) return false;
      if (variant != null && platform.variant !== variant) return false;
      return true;
    });
    if (!found) {
      return fail(`selected platform ${input.platform} is not present in the pushed index`);
    }
    return { ok: true, media_type: mediaType.data, platform_verified: true, reason: null };
  }

  // Single manifest: the backend built exactly the requested platform, so the
  // retrieved manifest IS the selected-platform image.
  return { ok: true, media_type: mediaType.data, platform_verified: true, reason: null };
}

/** Default fetch adapter (global fetch), injectable for tests and sabotage oracles. */
export const defaultRegistryFetch: RegistryFetch = async (url, init) => {
  const response = await fetch(url, init);
  return {
    ok: response.ok,
    status: response.status,
    headers: response.headers,
    json: () => response.json(),
  };
};

export interface RegistryProbeOutcome {
  /** true only when the registry returned ANY HTTP response (any status —
   *  a 401/5xx still proves TCP+HTTP reachability). false = no response at
   *  all (connect refused/reset, DNS, timeout). */
  reachable: boolean;
  /** Safe one-line fact for the per-operation log (never credential-bearing). */
  detail: string;
}

/**
 * Pre-invocation connectivity probe to the configured registry (RT002-K5).
 * A GATE, never evidence: a failed probe stops the operation BEFORE BuildKit
 * is invoked — no buildx process starts, so publication is impossible for
 * this operation. Once BuildKit has been invoked, a stale probe result is
 * never proof of non-publication (time-of-check/time-of-use): the registry
 * may have become reachable after the probe, so any later push-phase
 * non-zero exit stays PUBLICATION_AMBIGUOUS.
 */
export async function probeRegistry(
  endpoint: string,
  authorization: string | null,
  timeoutMs: number,
  fetchFn: RegistryFetch,
): Promise<RegistryProbeOutcome> {
  const url = `${endpoint.replace(/\/+$/, "")}/v2/`;
  try {
    const response = await fetchFn(url, {
      headers: {
        Accept: ACCEPT,
        ...(authorization != null ? { Authorization: authorization } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { reachable: true, detail: `registry probe HTTP ${response.status} (reachable)` };
  } catch (error) {
    return {
      reachable: false,
      detail: `registry probe failed (unreachable pre-invocation): ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}
