/**
 * SEP04-D (#731) — MCP capability/status projection for the integrations
 * domain. Admin-Web never invents MCP availability: status is read ONLY from
 * an authoritative source registered by the composition root, and an absent
 * or failing source stays UNKNOWN / UNAVAILABLE — never healthy, never zero.
 */
import { z } from "zod";

/** One MCP tool as published by the authoritative MCP registry/health source. */
export interface McpToolStatus {
  name: string;
  description?: string;
}

/**
 * Snapshot contract handed in by the composition root. `healthy === null`
 * means the source itself cannot confirm health; `tools === null` means the
 * tool catalogue is unknown. Both MUST stay null (never an empty fabrication)
 * when the source has no authoritative answer.
 */
export interface McpStatusSnapshot {
  /** Identity of the authoritative source (e.g. "control-plane-mcp-registry"). */
  source: string;
  /** Freshness stamp in ISO time, set by the source. */
  observedAt: string;
  healthy: boolean | null;
  tools: McpToolStatus[] | null;
}

/** Authoritative registered MCP status feed (implemented by the composition root). */
export interface McpStatusSource {
  snapshot(): McpStatusSnapshot | Promise<McpStatusSnapshot>;
}

const McpToolSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(1024).optional(),
});
const McpStatusSnapshotSchema = z.object({
  source: z.string().min(1).max(256),
  observedAt: z.string().min(1).max(64),
  healthy: z.boolean().nullable(),
  tools: z.array(McpToolSchema).max(256).nullable(),
});

export type McpProjectionState = "ready" | "unknown" | "unavailable";
export interface McpProjection {
  state: McpProjectionState;
  /** Authoritative source identity; null when no source is registered. */
  source: string | null;
  observedAt: string;
  healthy: boolean | null;
  tools: McpToolStatus[] | null;
  reason: string | null;
}

/**
 * Project an authoritative snapshot into the JSON wire shape. A snapshot that
 * fails schema validation is UNAVAILABLE — the response never falls back to
 * optimistic healthy/zero values for malformed upstream data.
 */
export function projectMcpSnapshot(raw: unknown): McpProjection {
  const parsed = McpStatusSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      state: "unavailable", source: null, observedAt: new Date().toISOString(),
      healthy: null, tools: null, reason: "mcp_status_malformed",
    };
  }
  return {
    state: "ready", source: parsed.data.source, observedAt: parsed.data.observedAt,
    healthy: parsed.data.healthy, tools: parsed.data.tools, reason: null,
  };
}

/** No authoritative MCP source is registered: UNKNOWN, not healthy. */
export function mcpUnknown(): McpProjection {
  return {
    state: "unknown", source: null, observedAt: new Date().toISOString(),
    healthy: null, tools: null, reason: "no_authoritative_mcp_source",
  };
}

/** Source threw: UNAVAILABLE. The caller maps this onto a typed 503. */
export function mcpUnavailable(): McpProjection {
  return {
    state: "unavailable", source: null, observedAt: new Date().toISOString(),
    healthy: null, tools: null, reason: "mcp_status_unavailable",
  };
}
