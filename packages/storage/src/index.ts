/**
 * @ecf/storage — storage domain (§9, M4): OSS/fs/mem backends implementing
 * contracts' StorageBackend, the canonical artifact layout (P7), tenant-scoped
 * caching with the shared-immutable guard (P8), and task-scoped short-lived
 * credential helpers (§16.3, §10.3 internal-first).
 */
export { FsBackend } from "./fs.ts";
export { MemBackend } from "./mem.ts";
export type { MemBackendOptions } from "./mem.ts";

// CHK002: op-scoped immutable checkpoint object transport (no delete/GC).
export { CheckpointObjectTransport, checkpointObjectPrefix } from "./checkpoints.ts";
export type {
  CheckpointObjectTransportOptions,
  CheckpointObjectPutInput,
  VerifiedCheckpointObjects,
} from "./checkpoints.ts";

export {
  OssBackend,
  buildOssClientOptions,
  buildOssEndpoint,
  defaultOssClientFactory,
  normalizeOssRegion,
} from "./oss.ts";
export type {
  OssBackendConfig,
  OssClientFactory,
  OssClientLike,
  OssClientOptions,
  OssCredentials,
  OssDeleteResult,
  OssGetResult,
  OssHeadResult,
  OssListObject,
  OssListV2Query,
  OssListV2Result,
  OssPutOptions,
  OssPutResult,
  OssRes,
  OssSignatureUrlOptions,
} from "./oss.ts";

export {
  ArtifactManager,
  jobArtifactKey,
  jobEvidenceKey,
  jobLogKey,
  jobSourceKey,
} from "./artifacts.ts";
export type { ArtifactManagerOptions } from "./artifacts.ts";
// T08 artifact bounds (F-D05): explicit limits + typed oversize failures used
// by execution collection.
export { ArtifactBoundsError, BoundedArtifactUploader } from "./artifacts.ts";
export type { ArtifactBounds, ArtifactLimitCode, BoundedUploaderOptions } from "./artifacts.ts";

export { CacheManager } from "./cache.ts";
export type { CacheEvictResult, CachePutOptions, CacheStats } from "./cache.ts";

export {
  assertLeastPrivilege,
  buildStorageCredentials,
  buildTaskPolicy,
  issueTaskCredentials,
} from "./credentials.ts";
export type {
  BuildStorageCredentialsInput,
  IssueTaskCredentialsInput,
  StsAssumer,
  StsCredentials,
  TaskStsCredentials,
} from "./credentials.ts";
