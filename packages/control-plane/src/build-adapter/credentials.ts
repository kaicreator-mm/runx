/**
 * RT002-K4 — registry credentials by reference (R1 review repair R3).
 *
 * The operator config carries only a REFERENCE (path to a docker config.json).
 * This module is the single place that resolves the reference into an
 * Authorization header value for the independent verification client; buildx
 * receives the same reference through the DOCKER_CONFIG environment variable
 * (never argv — see run.ts). Credential values are never placed in the
 * request, argv, env visible to logs, results, provenance or evidence, and
 * every resolved value is also returned for the log-redaction set.
 *
 * Bounded narrowing (recorded in the L3): only `auths` entries with a
 * base64 `auth` field (Basic user:password) are resolvable at this base.
 * `identitytoken` entries and credsStore/credHelpers indirection fail closed
 * (a resolution error is a typed pre-invocation rejection, never a
 * workaround); supporting a credential-helper process is a Controller-routed
 * change, not a local decision.
 */
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { sanitizeErrorText } from "@ecf/contracts";

export interface RegistryCredential {
  /** Authorization header value, e.g. "Basic <base64>" — NEVER logged or persisted. */
  authorization: string;
  /** Every resolved secret-shaped value, merged into the log-redaction set. */
  redact: string[];
}

export interface ResolvedRegistryCredential {
  credential: RegistryCredential | null;
  /** Sanitized operator-config defect fact when resolution fails closed. */
  error: string | null;
}

/** Host key forms docker uses in config.json `auths` for a registry endpoint. */
function authsKeyCandidates(host: string): string[] {
  return [host, `http://${host}`, `https://${host}`, `http://${host}/`, `https://${host}/`];
}

export async function resolveRegistryCredential(
  credentialsRef: string | null | undefined,
  endpoint: string,
): Promise<ResolvedRegistryCredential> {
  if (credentialsRef == null || credentialsRef === "") {
    return { credential: null, error: null };
  }
  const host = endpoint.replace(/^https?:\/\//, "").replace(/\/+$/, "");

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(credentialsRef, "utf8"));
  } catch (error) {
    return {
      credential: null,
      error: `configured registry credentials_ref is unreadable or not JSON: ${sanitizeErrorText(
        error instanceof Error ? error.message : String(error),
      )}`,
    };
  }

  const auths =
    parsed != null && typeof parsed === "object" && typeof (parsed as { auths?: unknown }).auths === "object"
      ? ((parsed as { auths: Record<string, unknown> }).auths as Record<string, unknown>)
      : null;
  if (auths == null) {
    return { credential: null, error: "configured registry credentials_ref carries no auths object" };
  }
  const entry = authsKeyCandidates(host)
    .map((key) => auths[key])
    .find((value) => value != null && typeof value === "object") as
    | { auth?: unknown; identitytoken?: unknown }
    | undefined;
  if (entry == null) {
    return {
      credential: null,
      error: `configured registry credentials_ref has no credential entry for host ${host}`,
    };
  }
  if (typeof entry.auth !== "string" || entry.auth === "") {
    // identitytoken / credsStore / credHelpers indirection: fail closed, never work around.
    return {
      credential: null,
      error:
        "configured registry credentials_ref entry is not a resolvable Basic auth reference " +
        "(identitytoken/credsStore/credHelpers are unsupported at this base)",
    };
  }
  const decoded = Buffer.from(entry.auth, "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator <= 0 || separator === decoded.length - 1) {
    return { credential: null, error: "configured registry credentials_ref auth entry is not a user:password pair" };
  }
  const password = decoded.slice(separator + 1);
  return {
    credential: {
      authorization: `Basic ${entry.auth}`,
      redact: [entry.auth, decoded, password],
    },
    error: null,
  };
}

/** DOCKER_CONFIG environment value for the buildx invocation (a path, never a value). */
export function dockerConfigEnv(credentialsRef: string | null | undefined): string | null {
  if (credentialsRef == null || credentialsRef === "") return null;
  return dirname(credentialsRef);
}
