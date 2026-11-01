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
} from "@ecf/contracts";
import type { CellProfile, LaunchNetwork } from "@ecf/contracts";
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
  return {
    network: Object.freeze(network),
    cellId: cell.cellId,
    configRevision: effectiveCellRevision(cell),
  };
}
