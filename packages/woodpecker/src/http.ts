/**
 * Shared HTTP plumbing for the two outbound clients (Woodpecker server API and
 * ECF control plane): Bearer auth, per-request timeout, bounded retry with
 * exponential backoff on 5xx / network errors (injectable sleeper), and
 * uniform EcfError mapping.
 *
 * Retry policy:
 * - 5xx and connection-level failures are retryable (exponential backoff);
 * - timeouts are NOT retried (the caller's tick loop provides the next try);
 * - 4xx are NOT retried (401 -> unauthorized, 404/405 -> not_found, ...).
 */
import { z } from "zod";
import { EcfError } from "@ecf/contracts";

export interface FetchResponseLike {
  readonly status: number;
  readonly ok: boolean;
  text(): Promise<string>;
}

export interface FetchInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** Minimal structural fetch — the global fetch is assignable to this. */
export type FetchLike = (url: string, init?: FetchInitLike) => Promise<FetchResponseLike>;

/**
 * Admin token, injected (P9 / §16.2: secrets never live in config objects or
 * the audit trail). Either a static string or a lazy/rotating source.
 */
export type AdminTokenSource = string | (() => string | Promise<string>);

export type Sleeper = (ms: number) => Promise<void>;

export const defaultSleeper: Sleeper = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** zod parse that maps wire-shape violations onto EcfError("provider_error"). */
export function zparse<T>(schema: z.ZodType<T>, raw: unknown, what: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new EcfError("provider_error", `unexpected ${what} shape`, { issues: result.error.issues });
  }
  return result.data;
}

export interface RequestOptions {
  method?: "GET" | "POST" | "DELETE";
  /** JSON body; serialized when present. */
  body?: unknown;
  timeoutMs?: number;
  /** Extra attempts after the first one, for 5xx / network errors. */
  maxRetries?: number;
  /** Exponential backoff base; attempt n sleeps retryBaseMs * 2^(n-1). */
  retryBaseMs?: number;
  sleeper?: Sleeper;
  /** API name used in error messages, e.g. "woodpecker". */
  api?: string;
}

function mapHttpStatus(api: string, method: string, path: string, status: number, body: string): EcfError {
  const where = `${api} HTTP ${status} on ${method} ${path}`;
  const details = { status, body: body.slice(0, 2000) };
  if (status === 401 || status === 403) return new EcfError("unauthorized", `${where}: unauthorized`, details);
  if (status === 404) return new EcfError("not_found", `${where}: not found`, details);
  // 405 on e.g. POST /api/agents means the installed server lacks the endpoint;
  // callers detect the fallback case via code "not_found" (§14 fallback).
  if (status === 405) return new EcfError("not_found", `${where}: endpoint not supported`, details);
  if (status === 409) return new EcfError("conflict", `${where}: conflict`, details);
  if (status === 400 || status === 422) return new EcfError("validation", `${where}: bad request`, details);
  return new EcfError("provider_error", `${where}: request failed`, details);
}

export async function requestJson<T>(
  fetchImpl: FetchLike,
  baseUrl: string,
  path: string,
  token: AdminTokenSource,
  parse: (raw: unknown) => T,
  opts: RequestOptions = {},
): Promise<T> {
  const method = opts.method ?? "GET";
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxRetries = opts.maxRetries ?? 3;
  const retryBaseMs = opts.retryBaseMs ?? 200;
  const sleeper = opts.sleeper ?? defaultSleeper;
  const api = opts.api ?? "http";
  const url = `${baseUrl.replace(/\/+$/, "")}${path}`;
  const adminToken = typeof token === "function" ? await token() : token;

  let lastError: EcfError | undefined;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) await sleeper(retryBaseMs * 2 ** (attempt - 1));

    let res: FetchResponseLike;
    let timedOut = false;
    const controller = new AbortController();
    // Race the fetch against the timeout so the request fails even when the
    // fetch implementation ignores the abort signal; controller.abort() still
    // cancels real fetches.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("__ecf_request_timeout__"));
      }, timeoutMs);
    });
    try {
      res = await Promise.race([
        fetchImpl(url, {
          method,
          headers: {
            Authorization: `Bearer ${adminToken}`,
            Accept: "application/json",
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
    } catch (err) {
      clearTimeout(timer);
      if (timedOut) {
        // Timeouts are not retried: the scaler tick loop is the retry budget.
        throw new EcfError("provider_error", `${api} request timed out after ${timeoutMs}ms: ${method} ${path}`);
      }
      lastError = new EcfError("provider_error", `${api} request failed: ${method} ${path}: ${errorMessage(err)}`);
      continue; // connection-level failure: retryable
    }
    clearTimeout(timer);

    const text = await res.text().catch(() => "");
    if (res.status >= 500) {
      lastError = new EcfError("provider_error", `${api} server error ${res.status}: ${method} ${path}`, {
        status: res.status,
        body: text.slice(0, 2000),
      });
      continue; // 5xx: retry with exponential backoff
    }
    if (!res.ok) throw mapHttpStatus(api, method, path, res.status, text);

    let raw: unknown;
    if (text.trim().length === 0) {
      raw = undefined; // e.g. 204 responses
    } else {
      try {
        raw = JSON.parse(text);
      } catch {
        throw new EcfError("provider_error", `${api} returned invalid JSON: ${method} ${path}`, {
          status: res.status,
        });
      }
    }
    try {
      return parse(raw);
    } catch (err) {
      if (err instanceof EcfError) throw err;
      throw new EcfError("provider_error", `${api} response failed schema validation: ${method} ${path}`, {
        error: errorMessage(err),
      });
    }
  }
  throw lastError ?? new EcfError("internal", `${api}: request loop ended without result: ${method} ${path}`);
}
