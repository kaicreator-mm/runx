/**
 * Task-scoped storage credentials (§16.3): workers are untrusted (§16.1) and
 * get short-lived, least-privilege storage access — never long-lived cloud
 * credentials (P9). The control plane mints these per job assignment
 * (JobAssignment.storage_credentials); the actual STS AssumeRole HTTP call is
 * injected via StsAssumer so this package adds no SDK/network dependency.
 */
import type { StorageCredentials, Timestamp } from "@ecf/contracts";
import { EcfError, nowIso } from "@ecf/contracts";
import { assertSafeKey } from "./keys.ts";
import { toIsoUtc } from "./time.ts";

export interface TaskStsCredentials {
  accessKeyId: string;
  accessKeySecret: string;
  securityToken: string;
}

export interface BuildStorageCredentialsInput {
  backend: "oss" | "fs" | "mem";
  bucket?: string;
  region?: string;
  /** §10.3: hand workers the OSS *internal* endpoint whenever possible. */
  endpoint?: string;
  /** Worker may only touch keys under this prefix (§16.3 least privilege). */
  keyPrefix: string;
  ttlSeconds: number;
  /** Injectable clock (defaults to nowIso). */
  now?: () => Timestamp;
  /** Assumed-role STS material; required in practice for oss. */
  sts?: TaskStsCredentials;
}

/**
 * Build the StorageCredentials payload handed to a worker:
 * expires_at = now + ttlSeconds, canonical UTC timestamp.
 */
export function buildStorageCredentials(input: BuildStorageCredentialsInput): StorageCredentials {
  if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds <= 0) {
    throw new EcfError("validation", `ttlSeconds must be a positive integer, got ${input.ttlSeconds}`);
  }
  assertSafeKey(input.keyPrefix);
  if (input.backend === "oss" && !input.bucket) {
    throw new EcfError("validation", "bucket is required for oss storage credentials");
  }
  const now = input.now ?? nowIso;
  const issuedAtMs = Date.parse(now());
  if (Number.isNaN(issuedAtMs)) {
    throw new EcfError("validation", `now() did not produce a parseable timestamp`);
  }
  return {
    backend: input.backend,
    access_key_id: input.sts?.accessKeyId ?? null,
    access_key_secret: input.sts?.accessKeySecret ?? null,
    security_token: input.sts?.securityToken ?? null,
    bucket: input.bucket ?? null,
    region: input.region ?? null,
    endpoint: input.endpoint ?? null,
    key_prefix: input.keyPrefix,
    expires_at: toIsoUtc(new Date(issuedAtMs + input.ttlSeconds * 1000)),
  };
}

/**
 * Least-privilege check (§16.3): a task may only operate on keys under its
 * credential prefix. Throws EcfError("unauthorized") otherwise.
 */
export function assertLeastPrivilege(creds: StorageCredentials, requiredPrefix: string): void {
  if (typeof requiredPrefix !== "string" || requiredPrefix.length === 0) {
    throw new EcfError("validation", "requiredPrefix must be a non-empty string");
  }
  if (!requiredPrefix.startsWith(creds.key_prefix)) {
    throw new EcfError(
      "unauthorized",
      `storage access to "${requiredPrefix}" is outside the task-scoped prefix "${creds.key_prefix}" (§16.3 least privilege)`,
      { key_prefix: creds.key_prefix, required_prefix: requiredPrefix },
    );
  }
}

// ---------------------------------------------------------------------------
// STS AssumeRole (injected — no SDK dependency here)
// ---------------------------------------------------------------------------

export interface StsCredentials {
  accessKeyId: string;
  accessKeySecret: string;
  securityToken: string;
  /** Provider-reported expiry of the assumed role session. */
  expiration: Timestamp;
}

/** Implemented by the control plane's provider adapter (Aliyun STS). */
export interface StsAssumer {
  assume(
    roleArn: string,
    sessionName: string,
    policy: string,
    ttlSeconds: number,
  ): Promise<StsCredentials>;
}

const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/**
 * Aliyun RAM policy JSON granting ONLY oss:GetObject/PutObject/ListObjects on
 * `acs:oss:*:*:{bucket}/{keyPrefix}*` — the task-scoped least-privilege policy
 * (§16.3) passed to STS AssumeRole. Note: Aliyun evaluates ListObjects at
 * bucket level; deployments that need strict list scoping should pair this
 * with an oss:Prefix condition statement in the role's trust setup.
 */
export function buildTaskPolicy(bucket: string, keyPrefix: string): string {
  if (!BUCKET_NAME_RE.test(bucket)) {
    throw new EcfError("validation", `invalid oss bucket name: ${JSON.stringify(bucket)}`);
  }
  assertSafeKey(keyPrefix);
  if (/[*?]/.test(keyPrefix)) {
    throw new EcfError("validation", `keyPrefix must not contain wildcards: ${JSON.stringify(keyPrefix)}`);
  }
  const policy = {
    Version: "1",
    Statement: [
      {
        Effect: "Allow",
        Action: ["oss:GetObject", "oss:PutObject", "oss:ListObjects"],
        Resource: [`acs:oss:*:*:${bucket}/${keyPrefix}*`],
      },
    ],
  };
  return JSON.stringify(policy);
}

export interface IssueTaskCredentialsInput {
  roleArn: string;
  sessionName: string;
  bucket: string;
  region?: string;
  /** §10.3: prefer the internal endpoint for in-VPC workers. */
  endpoint?: string;
  keyPrefix: string;
  ttlSeconds: number;
  now?: () => Timestamp;
}

/**
 * Full §16.3 flow: assume the task role with the prefix-scoped policy, then
 * shape the result into worker StorageCredentials. Callers should set
 * ttlSeconds within the role's max session duration; assumed.expiration is
 * the provider-authoritative deadline.
 */
export async function issueTaskCredentials(
  sts: StsAssumer,
  input: IssueTaskCredentialsInput,
): Promise<StorageCredentials> {
  const policy = buildTaskPolicy(input.bucket, input.keyPrefix);
  const assumed = await sts.assume(input.roleArn, input.sessionName, policy, input.ttlSeconds);
  if (
    typeof assumed?.accessKeyId !== "string" ||
    typeof assumed?.accessKeySecret !== "string" ||
    typeof assumed?.securityToken !== "string"
  ) {
    throw new EcfError("provider_error", "STS assume returned incomplete credentials");
  }
  return buildStorageCredentials({
    backend: "oss",
    bucket: input.bucket,
    region: input.region,
    endpoint: input.endpoint,
    keyPrefix: input.keyPrefix,
    ttlSeconds: input.ttlSeconds,
    now: input.now,
    sts: {
      accessKeyId: assumed.accessKeyId,
      accessKeySecret: assumed.accessKeySecret,
      securityToken: assumed.securityToken,
    },
  });
}
