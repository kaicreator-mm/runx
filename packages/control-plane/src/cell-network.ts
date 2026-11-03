/**
 * C02 (v0.6.3): canonical, immutable Cell-owned VM network selection.
 *
 * This pure adapter accepts one already-frozen C01 Cell profile per acquire,
 * validates it again at the consumer boundary, and refuses any placement
 * drift or conflicting legacy network default. No provider/network I/O.
 * Absent Cell profile is handled by the existing legacy launch path.
 */
import {
  CellProfileSchema,
  EcfError,
  LaunchNetworkSchema,
  effectiveCellRevision,
  cellProxyWorkerEnv,
  WorkerLaunchPlanSchema,
  specHash,
} from "@ecf/contracts";
import type { CellProfile, CellSecurityGroupPlan, LaunchNetwork, WorkerLaunchPlan } from "@ecf/contracts";
import type { NetworkTopology } from "./config.ts";

export interface CellLaunchNetworkRequest {
  readonly cell: CellProfile;
  readonly provider: string;
  readonly region: string;
  readonly zone: string | null;
  readonly requestedEgressClass: LaunchNetwork["egress_class"];
  /** Legacy CP defaults must never silently override Cell topology. */
  readonly legacyNetwork: NetworkTopology;
}

export interface CellLaunchNetworkSelection {
  readonly network: LaunchNetwork;
  readonly cellId: string;
  readonly configRevision: string;
  /** Derived only from the strict C01-PROXY list; omitted on legacy Cell profiles. */
  readonly proxyPlan?: CellProxyLaunchPlan;
}

/**
 * C02: deterministic private Cell proxy specification.
 * Pure data: no listener binding and NO provider mutation in this compiler.
 * Live SG apply stays blocked until the provider can prove complete ingress
 * readback, so a silently truncated page can NEVER authorize a revoke.
 */
export interface CellProxyLaunchPlan {
  readonly listeners: ReadonlyArray<{
    readonly id: string;
    readonly purpose: "http" | "https" | "registry";
    readonly host: string;
    readonly port: number;
    readonly allowedCidrs: readonly string[];
    readonly readiness: Readonly<{ path: string; intervalSeconds: number }>;
  }>;
  readonly workerEnv: Readonly<Record<string, string>>;
  readonly sgPlan: Readonly<CellSecurityGroupPlan>;
}

function freezeProxyPlan<T>(item: T): T {
  if (item !== null && typeof item === "object") {
    for (const val of Object.values(item as object)) freezeProxyPlan(val);
    Object.freeze(item);
  }
  return item;
}

/** Schema re-parse prevents trusting plain unvalidated objects at this boundary. */
export function compileCellProxyLaunchPlan(input: CellProfile): CellProxyLaunchPlan | null {
  const cell = CellProfileSchema.parse(input);
  if (!cell.proxies || cell.proxies.length === 0) return null;
  const securityGroupId = cell.topology.securityGroupId;
  if (!securityGroupId || !cell.topology.vpcId || !cell.topology.vSwitchId) {
    throw new EcfError("validation", "private Cell proxy requires explicit Cell-owned VPC/subnet/SG");
  }
  if (cell.provider === "fake") {
    throw new EcfError("validation", "private Cell proxy listeners require a cloud Cell topology");
  }
  const listeners = cell.proxies.map((p) => ({
    id: p.id,
    purpose: p.purpose,
    host: p.listenHost,
    port: p.listenPort,
    allowedCidrs: [...p.allowedCidrs],
    readiness: { path: p.readiness.path, intervalSeconds: p.readiness.intervalSeconds },
  }));
  const sgPlan: CellSecurityGroupPlan = {
    securityGroupId,
    // Restrict ingress to the explicit private source CIDRs; the C02
    // downstream consumer may only reconcile its OWN Cell marker.
    ingressRules: cell.proxies.flatMap((p) => p.allowedCidrs.map((source) => ({
      protocol: "tcp" as const,
      portRange: String(p.listenPort),
      source,
      description: `ecf-cell-proxy:${cell.cellId}`,
    }))),
    // Egress to the private proxy listener only. Rule destination is stored
    // in the existing SecurityRulePlan.source field for this compiler; no
    // public CIDR is generated.
    egressRules: cell.proxies.map((p) => ({
      protocol: "tcp" as const,
      portRange: String(p.listenPort),
      source: `${p.listenHost}/32`,
      description: `ecf-cell-proxy:${cell.cellId}`,
    })),
  };
  return freezeProxyPlan({ listeners, workerEnv: { ...cellProxyWorkerEnv(cell) }, sgPlan });
}

export interface CellLaunchNetworkPlanRequest {
  readonly plan: WorkerLaunchPlan;
  readonly leaseId: string;
  readonly provider: string;
  readonly region: string;
  readonly zone: string | null;
  readonly requestedEgressClass: LaunchNetwork["egress_class"];
  readonly legacyNetwork: NetworkTopology;
}

/** Parse and verify the durable launch-plan digest and acquire binding. */
export function parseWorkerLaunchPlanSnapshot(input: unknown, expectedLeaseId?: string): WorkerLaunchPlan {
  const plan = WorkerLaunchPlanSchema.parse(input);
  const { planRevision, ...content } = plan;
  if (specHash(content) !== planRevision) {
    throw new EcfError("validation", "WorkerLaunchPlan snapshot digest mismatch");
  }
  if (expectedLeaseId !== undefined && plan.leaseId !== expectedLeaseId) {
    throw new EcfError("validation", "WorkerLaunchPlan snapshot lease identity mismatch");
  }
  return plan;
}

/** Compile proxy listeners and Cell-owned SG intent from the immutable lease snapshot. */
export function compileCellProxyLaunchPlanFromWorkerPlan(
  input: unknown,
  expectedLeaseId?: string,
): CellProxyLaunchPlan | null {
  const plan = parseWorkerLaunchPlanSnapshot(input, expectedLeaseId);
  if (!plan.proxies || plan.proxies.length === 0) return null;
  const securityGroupId = plan.topology.securityGroupId;
  if (!securityGroupId || !plan.topology.vpcId || !plan.topology.vSwitchId ||
      plan.sgPlan.securityGroupId !== securityGroupId) {
    throw new EcfError("validation", "private Cell proxy snapshot requires matching explicit VPC/subnet/SG");
  }
  if (plan.backend === "fake") {
    throw new EcfError("validation", "private Cell proxy listeners require a cloud Cell topology");
  }
  if (plan.proxies.some((p) => p.readiness.path.startsWith("//"))) {
    throw new EcfError("validation", "Cell proxy readiness path must remain on the configured private endpoint");
  }
  const listeners = plan.proxies.map((p) => ({
    id: p.id,
    purpose: p.purpose,
    host: p.listenHost,
    port: p.listenPort,
    allowedCidrs: [...p.allowedCidrs],
    readiness: { path: p.readiness.path, intervalSeconds: p.readiness.intervalSeconds },
  }));
  const workerEnv = { ...cellProxyWorkerEnv({ proxies: plan.proxies }) };
  for (const [key, value] of Object.entries(workerEnv)) {
    if (plan.env[key] !== value) {
      throw new EcfError("validation", "WorkerLaunchPlan proxy environment does not match its endpoint snapshot");
    }
  }
  const sgPlan: CellSecurityGroupPlan = {
    securityGroupId,
    ingressRules: plan.proxies.flatMap((p) => p.allowedCidrs.map((source) => ({
      protocol: "tcp" as const,
      portRange: String(p.listenPort),
      source,
      description: `ecf-cell-proxy:${plan.cellId}`,
    }))),
    egressRules: plan.proxies.map((p) => ({
      protocol: "tcp" as const,
      portRange: String(p.listenPort),
      source: `${p.listenHost}/32`,
      description: `ecf-cell-proxy:${plan.cellId}`,
    })),
  };
  return freezeProxyPlan({ listeners, workerEnv, sgPlan });
}

/** Select network from the exact persisted lease plan; never consult current Cell config. */
export function selectCellLaunchNetworkFromWorkerPlan(
  input: CellLaunchNetworkPlanRequest,
): CellLaunchNetworkSelection {
  const plan = parseWorkerLaunchPlanSnapshot(input.plan, input.leaseId);
  const topology = plan.topology;
  if (plan.backend === "fake" || plan.backend !== input.provider || topology.region !== input.region) {
    throw new EcfError("validation", "WorkerLaunchPlan provider/region does not match acquired compute offer");
  }
  if (!topology.zone || !input.zone || topology.zone !== input.zone) {
    throw new EcfError("validation", "Cell VM requires exact zone-pinned placement");
  }
  if (!topology.vpcId || !topology.vSwitchId || !topology.securityGroupId) {
    throw new EcfError("validation", "Cell VM requires explicit VPC, subnet and shared security group");
  }
  if (input.requestedEgressClass !== topology.egressClass) {
    throw new EcfError("validation", "Cell egress class differs from requested policy");
  }
  const old = input.legacyNetwork;
  const legacySubnet = old.subnetByZone[input.zone];
  const legacySg = old.securityGroupByRegion[input.region];
  if ((old.vpcId && old.vpcId !== topology.vpcId) ||
      (legacySubnet && legacySubnet !== topology.vSwitchId) ||
      (legacySg && legacySg !== topology.securityGroupId) ||
      (old.egressGateway && old.egressGateway !== topology.egressGateway) ||
      (old.publicIp && !topology.publicIp)) {
    throw new EcfError("validation", "legacy provider network default conflicts with canonical WorkerLaunchPlan");
  }
  const network = LaunchNetworkSchema.parse({
    public_ip: topology.publicIp,
    vpc_id: topology.vpcId,
    subnet_id: topology.vSwitchId,
    security_group_id: topology.securityGroupId,
    egress_class: topology.egressClass,
    egress_gateway: topology.egressGateway ?? null,
  });
  const proxyPlan = compileCellProxyLaunchPlanFromWorkerPlan(plan, input.leaseId);
  return {
    network: Object.freeze(network),
    cellId: plan.cellId,
    configRevision: plan.configRevision,
    ...(proxyPlan ? { proxyPlan } : {}),
  };
}

export function selectCellLaunchNetwork(input: CellLaunchNetworkRequest): CellLaunchNetworkSelection {
  const cell = CellProfileSchema.parse(input.cell);
  const topology = cell.topology;
  if (cell.provider === "fake" || cell.provider !== input.provider || topology.region !== input.region) {
    throw new EcfError("validation", "Cell provider/region does not match acquired compute offer");
  }
  if (!topology.zone || !input.zone || topology.zone !== input.zone) {
    throw new EcfError("validation", "Cell VM requires exact zone-pinned placement");
  }
  if (!topology.vpcId || !topology.vSwitchId || !topology.securityGroupId) {
    throw new EcfError("validation", "Cell VM requires explicit VPC, subnet and shared security group");
  }
  if (input.requestedEgressClass !== topology.egressClass) {
    throw new EcfError("validation", "Cell egress class differs from requested policy");
  }
  const old = input.legacyNetwork;
  const legacySubnet = old.subnetByZone[input.zone];
  const legacySg = old.securityGroupByRegion[input.region];
  if ((old.vpcId && old.vpcId !== topology.vpcId) ||
      (legacySubnet && legacySubnet !== topology.vSwitchId) ||
      (legacySg && legacySg !== topology.securityGroupId) ||
      (old.egressGateway && old.egressGateway !== topology.egressGateway) ||
      (old.publicIp && !topology.publicIp)) {
    throw new EcfError("validation", "legacy provider network default conflicts with canonical Cell");
  }
  const network = LaunchNetworkSchema.parse({
    public_ip: topology.publicIp,
    vpc_id: topology.vpcId,
    subnet_id: topology.vSwitchId,
    security_group_id: topology.securityGroupId,
    egress_class: topology.egressClass,
    egress_gateway: topology.egressGateway ?? null,
  });
  const proxyPlan = compileCellProxyLaunchPlan(cell);
  return {
    network: Object.freeze(network),
    cellId: cell.cellId,
    configRevision: effectiveCellRevision(cell),
    ...(proxyPlan ? { proxyPlan } : {}),
  };
}
