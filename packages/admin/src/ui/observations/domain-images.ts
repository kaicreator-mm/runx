/** CQ06B images: mechanically moved pure domain projector (no owner I/O). */
import type { ConsoleObservation, ReadOutcome } from "./types.ts";
import { OWNER_DOMAIN_NODE_IMAGE, OWNER_DOMAIN_RUNTIME_REVISION } from "./types.ts";
import { projectReadOutcome, observation, provenanceOf, resolveFreshness, incompleteWindowObservation } from "./core.ts";

// ---------------------------------------------------------------------------
// 资源→计算 / 环境 — NodeImage vs RuntimeRevision identity separation
// ---------------------------------------------------------------------------

export interface NodeImageProjectionInput {
  outcome: ReadOutcome<{ revisions: unknown[]; active_revision_id: string | null }>;
  now?: Date | string;
  maxAgeSeconds?: number;
}

/** Node-image revisions always project under the node_image owner domain. */
export function projectNodeImages(input: NodeImageProjectionInput): ConsoleObservation<unknown> {
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — success reads fail closed to UNKNOWN with the
  // caller expiry preserved; failed reads keep UNAVAILABLE/DENIED.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  if (incomplete && input.outcome.kind === "ok") {
    return incompleteWindowObservation(
      "compute/node-images",
      OWNER_DOMAIN_NODE_IMAGE,
      "control-plane:/v1/node-images",
      null,
      input.outcome.observedAt,
      "owner_api",
    );
  }
  return projectReadOutcome({
    objectId: "compute/node-images",
    ownerDomain: OWNER_DOMAIN_NODE_IMAGE,
    source: "control-plane:/v1/node-images",
    tenant: null,
    outcome: input.outcome,
    freshness,
  });
}

export interface RuntimeRevisionProjectionInput {
  /** Known revision ID/context link; null means "no addressable revision". */
  revisionId: string | null;
  outcome: ReadOutcome<{ revision_id: string; repository: string; digest: string } | null>;
  now?: Date | string;
  maxAgeSeconds?: number;
}

/**
 * RuntimeRevision detail projection: distinct owner domain from NodeImage;
 * without a known ID there is no revision inventory (no public list —
 * address by known ID/context link only).
 */
export function projectRuntimeRevisionDetail(input: RuntimeRevisionProjectionInput): ConsoleObservation<unknown> {
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — success reads fail closed to UNKNOWN with the
  // caller expiry preserved; failed reads keep UNAVAILABLE/DENIED.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  const source = `admin:/api/v1/runtime-revisions/${input.revisionId ?? "by-known-id"}`;
  if (input.revisionId == null) {
    return observation(
      "environment/runtime-revision",
      OWNER_DOMAIN_RUNTIME_REVISION,
      "unknown",
      null,
      "RuntimeRevision list not available: address by known ID/context link only",
      provenanceOf(source, null, null, "configured_only"),
    );
  }
  if (incomplete && input.outcome.kind === "ok") {
    return incompleteWindowObservation(
      `environment/runtime-revision/${input.revisionId}`,
      OWNER_DOMAIN_RUNTIME_REVISION,
      source,
      null,
      input.outcome.observedAt,
      "owner_api",
    );
  }
  return projectReadOutcome({
    objectId: `environment/runtime-revision/${input.revisionId}`,
    ownerDomain: OWNER_DOMAIN_RUNTIME_REVISION,
    source,
    tenant: null,
    outcome: input.outcome,
    freshness,
  });
}

