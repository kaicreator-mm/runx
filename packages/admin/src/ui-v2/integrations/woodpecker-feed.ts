/** Truth-preserving Admin projection for CP Woodpecker lease feeds. */
export interface WoodpeckerLeaseView {
  lease_id: string;
  state: string;
  resource_class: string;
  agent_name?: string | null;
  idle_since?: string | null;
  created_at?: string;
}

export type WoodpeckerLeaseFeed =
  | { kind: "ready"; leases: readonly WoodpeckerLeaseView[] }
  | { kind: "unavailable"; reason: "transport" | "invalid_response" };

export function decodeWoodpeckerLeaseFeed(raw: unknown, transportFailed = false): WoodpeckerLeaseFeed {
  if (transportFailed) return { kind: "unavailable", reason: "transport" };
  const rows = Array.isArray(raw) ? raw
    : raw && typeof raw === "object" && !Array.isArray(raw) &&
        Array.isArray((raw as { leases?: unknown }).leases)
      ? (raw as { leases: unknown[] }).leases
      : null;
  if (!rows || !rows.every((row) =>
    row && typeof row === "object" && !Array.isArray(row) &&
    typeof row.lease_id === "string" && row.lease_id.length > 0 &&
    typeof row.state === "string" && row.state.length > 0 &&
    typeof row.resource_class === "string" && row.resource_class.length > 0
  )) {
    return { kind: "unavailable", reason: "invalid_response" };
  }
  return { kind: "ready", leases: rows as WoodpeckerLeaseView[] };
}
