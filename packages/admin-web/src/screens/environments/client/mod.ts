/**
 * SEP04-B (#729) — same-origin JSON client for the environment/execution v2
 * boundary. Mirrors the shared api.ts discipline exactly: only /api/v2/admin/
 * environment paths, session cookies, JSON-only, fail closed on redirects or
 * HTML. The browser never talks to the control plane directly.
 */
import { ApiFailure } from "../../../api.js";

const PATH_PATTERN = /^\/api\/v2\/admin\/environments(?:\/[a-zA-Z0-9_.:%-]+)*(?:\/schema)?$/;

async function requestEnvironmentJson<T>(
  path: string,
  options?: { method?: "GET" | "POST"; body?: Record<string, unknown> },
): Promise<T> {
  if (!PATH_PATTERN.test(path) || path.includes("//")) {
    throw new ApiFailure(400, "invalid_api_path");
  }
  const res = await fetch(path, {
    method: options?.method ?? "GET",
    credentials: "same-origin", mode: "same-origin", redirect: "error",
    cache: "no-store",
    headers: { "Accept": "application/json", ...(options?.body ? { "Content-Type": "application/json" } : {}) },
    ...(options?.body ? { body: JSON.stringify(options.body) } : {}),
  });
  if (!res.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    throw new ApiFailure(res.status, "non_json_response");
  }
  const data: unknown = await res.json();
  if (!res.ok) {
    const error = data && typeof data === "object" && "error" in data ? (data as { error?: unknown }).error : null;
    const code = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code : "http_error";
    const operationId = error && typeof error === "object" && "operation_id" in error &&
      typeof (error as { operation_id?: unknown }).operation_id === "string"
      ? (error as { operation_id: string }).operation_id : null;
    const failure = new ApiFailure(res.status, code) as ApiFailure & { operationId?: string | null };
    failure.operationId = operationId;
    throw failure;
  }
  return data as T;
}

const enc = (id: string): string => encodeURIComponent(id).replace(/\./g, "%2E");

export interface EnvironmentAccepted {
  ok: true; accepted: true; observedAt: string;
  operation: { op_id: string; env_id: string; kind: string; phase: string };
  outcome: { operation_id: string; state: string; terminal: boolean };
}

export const environmentsApi = {
  schema: () => requestEnvironmentJson<{ ok: true; revision: string; forms: unknown }>(
    "/api/v2/admin/environments/schema"),
  list: () => requestEnvironmentJson<{ ok: true; environments: unknown[]; observedAt: string }>(
    "/api/v2/admin/environments"),
  detail: (envId: string) => requestEnvironmentJson<{ ok: true; environment: unknown; observedAt: string }>(
    `/api/v2/admin/environments/${enc(envId)}`),
  create: (payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>("/api/v2/admin/environments", { method: "POST", body: payload }),
  execute: (envId: string, payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>(`/api/v2/admin/environments/${enc(envId)}/execute`, { method: "POST", body: payload }),
  save: (envId: string, payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>(`/api/v2/admin/environments/${enc(envId)}/save`, { method: "POST", body: payload }),
  release: (envId: string, payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>(`/api/v2/admin/environments/${enc(envId)}/release`, { method: "POST", body: payload }),
  resume: (envId: string, payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>(`/api/v2/admin/environments/${enc(envId)}/resume`, { method: "POST", body: payload }),
  delete: (envId: string, payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>(`/api/v2/admin/environments/${enc(envId)}/delete`, { method: "POST", body: payload }),
  poll: (envId: string, opId: string) =>
    requestEnvironmentJson<{ ok: true; operation: { op_id: string; phase: string }; outcome: { state: string; terminal: boolean }; environment_state: string; observedAt: string }>(
      `/api/v2/admin/environments/${enc(envId)}/operations/${enc(opId)}`),
  executions: (envId: string) =>
    requestEnvironmentJson<{ ok: true; executions: unknown[]; observedAt: string }>(
      `/api/v2/admin/environments/${enc(envId)}/executions`),
  executionResult: (envId: string, executionId: string) =>
    requestEnvironmentJson<{ ok: true; execution: unknown; outcome: unknown; observedAt: string }>(
      `/api/v2/admin/environments/${enc(envId)}/executions/${enc(executionId)}`),
  executionLogs: (envId: string, executionId: string) =>
    requestEnvironmentJson<{ ok: true; entries: { at: string; stream: string; text: string }[]; observedAt: string }>(
      `/api/v2/admin/environments/${enc(envId)}/executions/${enc(executionId)}/logs`),
  checkpoint: (envId: string) =>
    requestEnvironmentJson<{ ok: true; checkpoint: unknown; observedAt: string }>(
      `/api/v2/admin/environments/${enc(envId)}/checkpoint`),
};

export type EnvironmentsApi = typeof environmentsApi;
