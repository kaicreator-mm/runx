/**
 * SEP04-A (#728) — resource screen feeds. Shapes mirror the JSON domain
 * registrar (packages/admin/src/api-v2/resources/); the browser only ever
 * talks to the same-origin admin JSON gateway, never to CP/providers.
 */

export interface ResourceLeaseOffer {
  instanceType: string | null;
  pricePerHour: number | null;
  currency: string | null;
}

export interface ResourceLeaseRow {
  id: string;
  state: string;
  provider: string;
  resourceClass: string;
  region: string | null;
  resourceId: string | null;
  purpose: string | null;
  expiresAt: string | null;
  createdAt: string | null;
  offer: ResourceLeaseOffer | null;
  terminal: boolean;
}

export interface ResourceLeaseFeed {
  ok: true;
  leases: ResourceLeaseRow[];
  observedAt: string;
}

export interface ResourceNodeRow {
  id: string;
  status: string;
  cpuTotal: number;
  cpuAllocated: number;
  memoryGiB: number;
  memoryAllocatedGiB: number;
  arch: string | null;
  region: string | null;
  lastHeartbeat: string | null;
}

export interface ResourceNodesFeed {
  ok: true;
  kind: "fixed_pool";
  lifecycleNote: string;
  nodes: ResourceNodeRow[];
  observedAt: string;
}

export interface ResourceTopology {
  generatedAt: string;
  provenance: { source: string; tenantPinned: boolean; at: string }[];
  leases: {
    total: number;
    active: number;
    terminal: number;
    byState: Record<string, number>;
    byProvider: Record<string, number>;
    woodpeckerExecutors: number;
  };
  poolNodes: { total: number; byStatus: Record<string, number> };
}

export interface ResourcePlaneEvidence {
  plane: "network" | "storage";
  status: "unknown";
  evidence: null;
  note: string;
  at: string;
}

export interface ResourceTopologyFeed {
  ok: true;
  topology: ResourceTopology;
  network: ResourcePlaneEvidence;
  storage: ResourcePlaneEvidence;
}

export interface WebSshResult {
  ok: true;
  slot: number;
  url: string;
  expiresAt: string;
  note: string;
}

export interface SshOpenResult {
  ok: true;
  publicIp: string | null;
  port: number;
  eipAttached: boolean;
  note: string;
}

export type AdminRole = "viewer" | "operator" | "admin";
