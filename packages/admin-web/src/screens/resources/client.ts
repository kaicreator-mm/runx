/**
 * SEP04-A (#728) — resource screen JSON client. Thin typed wrappers over the
 * shared same-origin gateway helper (src/api.js); path characters outside the
 * gateway allowlist (notably ".") are percent-encoded like the existing client.
 */
import { requestJson } from "../../api.js";
import type {
  ResourceLeaseFeed,
  ResourceNodesFeed,
  ResourceTopologyFeed,
  SshOpenResult,
  WebSshResult,
} from "./types.js";

const enc = (id: string): string => encodeURIComponent(id).replace(/\./g, "%2E");

export const resourceApi = {
  leases: () => requestJson<ResourceLeaseFeed>("/api/v2/admin/resources/leases"),
  releaseLease: (id: string, body: { _csrf: string; confirm: true; expectedState: string; reason?: string }) =>
    requestJson<{ ok: true; accepted: true; code: "release_requested" }>(
      `/api/v2/admin/resources/leases/${enc(id)}/release`, { method: "POST", body }),
  openWebSsh: (id: string, csrf: string) =>
    requestJson<WebSshResult>(`/api/v2/admin/resources/leases/${enc(id)}/webssh`,
      { method: "POST", body: { _csrf: csrf, confirm: true } }),
  openSsh: (id: string, csrf: string, sourceIp: string) =>
    requestJson<SshOpenResult>(`/api/v2/admin/resources/leases/${enc(id)}/ssh-open`,
      { method: "POST", body: { _csrf: csrf, confirm: true, sourceIp } }),
  closeSsh: (id: string, csrf: string) =>
    requestJson<{ ok: true }>(`/api/v2/admin/resources/leases/${enc(id)}/ssh-close`,
      { method: "POST", body: { _csrf: csrf, confirm: true } }),
  nodes: () => requestJson<ResourceNodesFeed>("/api/v2/admin/resources/nodes"),
  topology: () => requestJson<ResourceTopologyFeed>("/api/v2/admin/resources/topology"),
  network: () => requestJson<ResourceTopologyFeed["network"] & { ok: true }>("/api/v2/admin/resources/network"),
  storage: () => requestJson<ResourceTopologyFeed["storage"] & { ok: true }>("/api/v2/admin/resources/storage"),
};
