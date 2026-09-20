/**
 * Key hygiene shared by all backends and managers. Storage keys are
 * slash-separated relative object keys ("jobs/j1/artifacts/out.txt"); absolute
 * paths, backslashes and any ".." are rejected up front so no backend can be
 * coerced into touching anything outside its root/bucket (defense in depth —
 * FsBackend additionally re-checks the resolved path).
 */
import { EcfError } from "@ecf/contracts";

export interface AssertSafeKeyOptions {
  /** Allow "" (used for list prefixes meaning "everything"). */
  allowEmpty?: boolean;
}

/** Validate a full storage key (may contain "/" separators). */
export function assertSafeKey(key: string, options?: AssertSafeKeyOptions): void {
  if (typeof key !== "string") {
    throw new EcfError("validation", `storage key must be a string, got ${typeof key}`);
  }
  if (key.length === 0) {
    if (options?.allowEmpty === true) return;
    throw new EcfError("validation", "storage key must not be empty");
  }
  if (key.startsWith("/")) {
    throw new EcfError("validation", `absolute storage keys are not allowed: ${JSON.stringify(key)}`);
  }
  if (key.includes("\\")) {
    throw new EcfError("validation", `backslashes are not allowed in storage keys: ${JSON.stringify(key)}`);
  }
  if (key.includes("..")) {
    throw new EcfError("validation", `path traversal ("..") is not allowed in storage keys: ${JSON.stringify(key)}`);
  }
  if (key.includes("\0")) {
    throw new EcfError("validation", `null bytes are not allowed in storage keys: ${JSON.stringify(key)}`);
  }
}

/** Validate a single path segment (job ids, artifact names, tenant ids...). */
export function assertSafePathPart(part: string, label: string): void {
  if (typeof part !== "string" || part.length === 0) {
    throw new EcfError("validation", `${label} must be a non-empty string`);
  }
  if (part.includes("/")) {
    throw new EcfError("validation", `${label} must not contain "/": ${JSON.stringify(part)}`);
  }
  assertSafeKey(part);
}

/** True for a plain (0x-prefixed-free) sha256 hex digest. */
export function isSha256Hex(value: string): boolean {
  return /^[0-9a-f]{64}$/i.test(value);
}
