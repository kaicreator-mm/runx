/**
 * Shared primitives: ids, timestamps, byte sizes, resource labels (§17.2), errors.
 */
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";

export const IdSchema = z.string().min(1).max(128);
export type Id = z.infer<typeof IdSchema>;

export const TimestampSchema = z.iso.datetime();
export type Timestamp = z.infer<typeof TimestampSchema>;

export function nowIso(): Timestamp {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function newId(prefix: string): Id {
  return `${prefix}-${randomUUID()}`;
}

// ---------------------------------------------------------------------------
// Byte sizes: either a non-negative integer (bytes) or a string like "200MiB".
// ---------------------------------------------------------------------------

export const ByteSizeSchema = z.union([
  z.number().int().nonnegative(),
  z.string().regex(/^\d+(?:\.\d+)?\s*(?:B|KiB|MiB|GiB|TiB|KB|MB|GB|TB)$/i),
]);
export type ByteSize = z.infer<typeof ByteSizeSchema>;

const BYTE_UNITS: Record<string, number> = {
  B: 1,
  KIB: 1024,
  MIB: 1024 ** 2,
  GIB: 1024 ** 3,
  TIB: 1024 ** 4,
  KB: 1000,
  MB: 1000 ** 2,
  GB: 1000 ** 3,
  TB: 1000 ** 4,
};

export function parseBytes(value: ByteSize): number {
  if (typeof value === "number") return value;
  const m = /^(\d+(?:\.\d+)?)\s*([A-Za-z]+)$/.exec(value.trim());
  if (!m) throw new EcfError("validation", `invalid byte size: ${value}`);
  const unit = BYTE_UNITS[(m[2] as string).toUpperCase()];
  if (unit === undefined) throw new EcfError("validation", `unknown byte unit in: ${value}`);
  return Math.round(Number(m[1]) * unit);
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)}GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)}MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)}KiB`;
  return `${bytes}B`;
}

// ---------------------------------------------------------------------------
// Resource labels (§17.2): every managed resource must be self-describing.
// ---------------------------------------------------------------------------

export const EcfLabel = {
  managed: "ecf:managed",
  deployment: "ecf:deployment",
  lease: "ecf:lease",
  expiresAt: "ecf:expires_at",
  tenant: "ecf:tenant",
  purpose: "ecf:purpose",
} as const;

export interface ManagedLabelInput {
  deployment: string;
  leaseId?: string;
  tenant?: string;
  purpose?: string;
  expiresAt?: Timestamp;
}

export function managedLabels(input: ManagedLabelInput): Record<string, string> {
  const labels: Record<string, string> = {
    [EcfLabel.managed]: "true",
    [EcfLabel.deployment]: input.deployment,
  };
  if (input.leaseId) labels[EcfLabel.lease] = input.leaseId;
  if (input.tenant) labels[EcfLabel.tenant] = input.tenant;
  if (input.purpose) labels[EcfLabel.purpose] = input.purpose;
  if (input.expiresAt) labels[EcfLabel.expiresAt] = input.expiresAt;
  return labels;
}

/**
 * A resource is a GC candidate only when it is managed AND belongs to this
 * deployment (§17.5). Expiry and grace are checked by the sweeper itself.
 */
export function isManagedBy(labels: Record<string, string> | undefined, deployment: string): boolean {
  if (!labels) return false;
  return labels[EcfLabel.managed] === "true" && labels[EcfLabel.deployment] === deployment;
}

// ---------------------------------------------------------------------------
// Hashing helpers (canonical JSON, stable ids/tokens).
// ---------------------------------------------------------------------------

/** Deterministic JSON stringify (sorted object keys) for hashing.
 *  Matches JSON semantics: undefined object keys are omitted, undefined array
 *  items become null — never emits the bare token `undefined` (invalid JSON). */
export function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Deterministic per-lease SSH port (§10.1 break-glass): high, unprivileged,
 * stable for the lease's lifetime so SG rules and sshd config agree without
 * any state. Range [20000, 40000).
 */
export function sshPortFor(leaseId: string): number {
  const h = createHash("sha256").update(`ecf-ssh:${leaseId}`, "utf8").digest();
  return 20000 + (h.readUInt32BE(0) % 20000);
}

export function specHash(spec: unknown): string {
  return sha256Hex(stableStringify(spec));
}

/**
 * Deterministic break-glass operation identity (D001, §10.1): stable for one
 * break-glass lifecycle over (deployment, provider, lease, instance). A retry
 * of the same lifecycle reuses the same operation id (and therefore the same
 * provider-side idempotency identity); `generation` lets a genuinely new
 * lifecycle start after the previous one reached terminal release.
 */
export function breakGlassOperationId(input: {
  deployment: string;
  provider: string;
  leaseId: string;
  instanceId: string;
  generation?: number;
}): string {
  const generation = input.generation ?? 1;
  const hex = sha256Hex(
    `ecf-breakglass-v1:${input.deployment}:${input.provider}:${input.leaseId}:${input.instanceId}:${generation}`,
  );
  return `bg-${hex.slice(0, 24)}-g${generation}`;
}

/**
 * Deterministic provider client token (§17.1): the same lease + epoch always
 * produces the same token, so acquire retries cannot create duplicates (AC8).
 * Formatted as a UUID for providers that require one (Aliyun ClientToken).
 */
export function deterministicAcquireToken(leaseId: string, epoch: number): string {
  const hex = sha256Hex(`ecf-acquire-v1:${leaseId}:${epoch}`).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// ---------------------------------------------------------------------------
// Secret-safe error text (D001 review P2-02)
// ---------------------------------------------------------------------------

/**
 * Credential-shaped material that must never survive into durable records or
 * surfaced provider error text. Tencent SecretIds start with AKID, Aliyun
 * access-key ids with LTAI, and bearer/JWT material is caught by shape; the
 * assignment pattern keys off the VALUE context (secret/password/token/key…)
 * so env-var spellings like `TENCENT_CLOUD_ACCESS_KEY_SECRET=…` are caught
 * even though `_SECRET` has no word boundary.
 */
/** Credential-shaped tokens replaced wholesale. */
const SECRET_TOKEN_PATTERNS: RegExp[] = [
  /\bAKID[A-Za-z0-9]{8,}\b/g, // Tencent SecretId
  /\bLTAI[A-Za-z0-9]{8,}\b/g, // Aliyun AccessKeyId
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, // JWT
  /\b(Bearer|Basic)\s+[A-Za-z0-9+/=._-]{12,}/gi, // auth header value
  /\b[A-Za-z0-9+/]{40,}={0,2}\b/g, // long base64-ish blobs (SDK request dumps)
];

/** key=value assignments — keeps the key context, redacts the value. */
const SECRET_ASSIGNMENT_PATTERN =
  /([\w.-]*(?:secret|password|passwd|token|signature|authorization|credential|apikey|access_key)[\w.-]*\s*[:=]\s*)["']?[A-Za-z0-9+/=._-]{8,}/gi;

/**
 * Redact credential-shaped substrings, collapse whitespace, and bound the
 * length. Used before ANY error text is persisted (durable `last_error`) or
 * embedded in a surfaced provider error — raw SDK messages can carry request
 * dumps and must never reach the store (D001 review P2-02).
 */
export function sanitizeErrorText(text: string, maxLen = 300): string {
  let out = text.replace(/\s+/g, " ").trim();
  out = out.replace(SECRET_ASSIGNMENT_PATTERN, (_match, keyPrefix: string) => `${keyPrefix}[redacted]`);
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  if (out.length > maxLen) out = `${out.slice(0, maxLen)}…`;
  return out;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export const ErrorCodeSchema = z.enum([
  "validation",
  "not_found",
  "conflict",
  "stale_epoch",
  "budget_exceeded",
  "no_capacity",
  "provider_error",
  "idempotency_conflict",
  "unauthorized",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export class EcfError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "EcfError";
    this.code = code;
    this.details = details;
  }
}
