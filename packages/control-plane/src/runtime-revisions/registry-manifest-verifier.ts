/**
 * Production RuntimeManifestVerifier (RT003 injected-verifier port, wired per
 * the RT003 bound pack EXECUTION_CONTRACT §2 "Registry verifier is injected …
 * WIR001 later wires the real implementation/configuration" — the
 * Composition-Completion G1 seam, #220).
 *
 * The real implementation composes ONLY the merged RT002 owner machinery:
 * `verifyPublishedManifest` (independent manifest-by-digest retrieval, digest
 * + media type + selected-platform verification over plain HTTP(S)) and
 * `resolveRegistryCredential` (credentials BY REFERENCE, RT002-K4). It adds no
 * API route, no CLI surface, no credentials store and no registry GC. Every
 * fact is verified independently of the adapter: the caller-supplied
 * repository/digest/media-type/platform are only ACCEPTED when the configured
 * registry positively serves exactly that immutable identity with the platform
 * present; anything else is `verified: false` with a sanitized error (the
 * RT003 service maps that to PUBLICATION_AMBIGUOUS / typed verification
 * refusal — never READY).
 */
import { EcfError, sanitizeErrorText } from "@ecf/contracts";
import { resolveRegistryCredential } from "../build-adapter/credentials.ts";
import type { RegistryFetch } from "../build-adapter/verify.ts";
import { defaultRegistryFetch, verifyPublishedManifest } from "../build-adapter/verify.ts";
import type {
  RuntimeManifestVerificationInput,
  RuntimeManifestVerificationResult,
  RuntimeManifestVerifier,
} from "../runtime-revisions.ts";

const VERIFIER_DEPS_KEYS: readonly string[] = [
  "endpoint",
  "credentialsRef",
  "verifyTimeoutMs",
  "fetchFn",
];

export interface RegistryManifestVerifierDeps {
  /** Registry endpoint URL (RT002 operator config; http/https). */
  endpoint: string;
  /** docker-config.json path for the Authorization header; null = anonymous. */
  credentialsRef?: string | null;
  /** Per-verification retrieval timeout (RT002 operator `timeouts.verify_ms`). */
  verifyTimeoutMs: number;
  /** Injectable fetch (tests); defaults to the RT002 global-fetch adapter. */
  fetchFn?: RegistryFetch;
}

/** Safe, credential-free evidence fact recorded on verified revisions. */
const VERIFIED_EVIDENCE_REF = "oci-registry-manifest-verification";

export function createRegistryManifestVerifier(deps: RegistryManifestVerifierDeps): RuntimeManifestVerifier {
  for (const key of Object.keys(deps)) {
    if (!VERIFIER_DEPS_KEYS.includes(key)) {
      throw new EcfError("validation", `registry manifest verifier rejects unsupported dep key ${JSON.stringify(key)}`);
    }
  }
  if (typeof deps.endpoint !== "string" || !/^https?:\/\/.+/.test(deps.endpoint)) {
    throw new EcfError("validation", "registry manifest verifier requires an http(s) registry endpoint");
  }
  if (!Number.isInteger(deps.verifyTimeoutMs) || deps.verifyTimeoutMs <= 0) {
    throw new EcfError("validation", "registry manifest verifier requires a positive integer verify timeout");
  }
  const fetchFn = deps.fetchFn ?? defaultRegistryFetch;
  const endpoint = deps.endpoint;
  const credentialsRef = deps.credentialsRef ?? null;
  const verifyTimeoutMs = deps.verifyTimeoutMs;

  return {
    async verify(input: RuntimeManifestVerificationInput): Promise<RuntimeManifestVerificationResult> {
      let authorization: string | null = null;
      try {
        const resolved = await resolveRegistryCredential(credentialsRef, endpoint);
        if (resolved.error != null) {
          return { verified: false, error: sanitizeErrorText(resolved.error), evidence_ref: null };
        }
        authorization = resolved.credential?.authorization ?? null;
      } catch (error) {
        return {
          verified: false,
          error: sanitizeErrorText(error instanceof Error ? error.message : String(error)),
          evidence_ref: null,
        };
      }

      let outcome: Awaited<ReturnType<typeof verifyPublishedManifest>>;
      try {
        outcome = await verifyPublishedManifest(
          {
            endpoint,
            repository: input.repository,
            digest: input.manifest_digest,
            media_type: input.manifest_media_type,
            platform: input.platform,
            authorization,
            timeout_ms: verifyTimeoutMs,
          },
          fetchFn,
        );
      } catch (error) {
        return {
          verified: false,
          error: sanitizeErrorText(error instanceof Error ? error.message : String(error)),
          evidence_ref: null,
        };
      }

      if (
        !outcome.ok ||
        !outcome.platform_verified ||
        outcome.media_type == null ||
        outcome.media_type !== input.manifest_media_type
      ) {
        return {
          verified: false,
          error: sanitizeErrorText(
            outcome.reason ??
              (outcome.ok
                ? "registry verification did not positively verify the selected platform"
                : "registry manifest verification failed"),
          ),
          evidence_ref: null,
        };
      }
      return {
        verified: true,
        repository: input.repository,
        manifest_digest: input.manifest_digest,
        manifest_media_type: input.manifest_media_type,
        platform: input.platform,
        evidence_ref: VERIFIED_EVIDENCE_REF,
      };
    },
  };
}
