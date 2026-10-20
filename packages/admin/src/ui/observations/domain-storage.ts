/** CQ06B storage: mechanically moved pure domain projector (no owner I/O). */
import type { ConsoleObservation, ReadOutcome } from "./types.ts";
import { projectReadOutcome, observation, provenanceOf } from "./core.ts";

// ---------------------------------------------------------------------------
// 资源→存储 — local FS walk (modeled on `GET /storage`)
// ---------------------------------------------------------------------------

export interface LocalStorageWalkResult {
  root: string;
  /** Root directory stat succeeded — a missing backend is UNKNOWN, not 0 bytes. */
  exists: boolean;
  /** False when any subtree read failed mid-walk: totals are incomplete. */
  walk_completed: boolean;
  total_bytes: number;
  by_kind: Record<string, { bytes: number; files: number }>;
  job_dirs?: number;
  observedAt?: string;
}

export interface LocalStorageValue {
  scope: "local_fs_path";
  root: string;
  total_bytes: number;
  by_kind: Record<string, { bytes: number; files: number }>;
  job_dirs: number | null;
}

export interface LocalStorageProjectionInput {
  outcome: ReadOutcome<LocalStorageWalkResult>;
}

/**
 * Local storage projection: a single-host directory walk is explicitly
 * local-path scope and can never be labeled a global OSS/object-storage
 * total; partial walks and missing backends stay UNKNOWN.
 */
export function projectLocalStorageWalk(input: LocalStorageProjectionInput): ConsoleObservation<LocalStorageValue | null> {
  const outcome = input.outcome;
  const source = "local-fs:/var/lib/ecf/storage";
  if (outcome.kind === "ok") {
    const walk = outcome.value;
    if (!walk.exists) {
      return observation(
        "storage/local-fs",
        "storage",
        "unknown",
        null,
        `storage root ${walk.root} not present (missing backend is UNKNOWN, not zero bytes)`,
        provenanceOf(`local-fs:${walk.root}`, null, walk.observedAt, "local_fs_walk"),
      );
    }
    if (!walk.walk_completed) {
      return observation(
        "storage/local-fs",
        "storage",
        "unknown",
        null,
        `partial local walk of ${walk.root}; totals incomplete, presenting no numbers`,
        provenanceOf(`local-fs:${walk.root}`, null, walk.observedAt, "local_fs_walk"),
      );
    }
    const value: LocalStorageValue = {
      scope: "local_fs_path",
      root: walk.root,
      total_bytes: walk.total_bytes,
      by_kind: walk.by_kind,
      job_dirs: walk.job_dirs ?? null,
    };
    return observation(
      "storage/local-fs",
      "storage",
      "known",
      value,
      null,
      provenanceOf(`local-fs:${walk.root}`, null, walk.observedAt, "local_fs_walk"),
    );
  }
  return projectReadOutcome<LocalStorageWalkResult>({
    objectId: "storage/local-fs",
    ownerDomain: "storage",
    source,
    tenant: null,
    outcome,
    reliability: "local_fs_walk",
  }) as ConsoleObservation<LocalStorageValue | null>;
}

