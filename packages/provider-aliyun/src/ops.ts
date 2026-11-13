/**
 * One-time, reusable, idempotent provisioning helpers, ported from
 * spotpick-ref/src/spotpick/aliyun_ops.py but ECF-tagged and private-by-default:
 *
 * - Everything created is tagged with managedLabels (§17.2) and named ecf-*;
 *   untagged resources are NEVER reused or modified (docs/design.md D4: a live
 *   account had a security group open to 0.0.0.0/0 — reusing or deleting
 *   untagged resources is costly).
 * - Security groups get NO inbound rules by default: workers are
 *   outbound-only, control flow is node-agent → control plane over outbound
 *   mTLS (§10.1, §11). SSH is break-glass only (§10.1) — a single CIDR, with
 *   stale rules revoked like the Python predecessor (VPN egress IPs rotate).
 * - A zone without a vSwitch cannot launch anything, so ensureVSwitch creates
 *   one in the region's default VPC from a free 172.30.x.0/24
 *   (docs/05-aliyun.md; vSwitches are free of charge).
 */
import { randomUUID } from "node:crypto";
import { EcfError, EcfLabel, managedLabels } from "@ecf/contracts";
import type { CellSecurityGroupPlan } from "@ecf/contracts";
import { apiErrorMessage, toTagItems } from "./client.ts";
import type { AliyunClients, SecurityGroupPermissionItem, SecurityGroupRuleParams } from "./client.ts";
import { defaultSleeper } from "./util.ts";
import type { Sleeper } from "./util.ts";

/** vSwitch naming: one per zone inside the default VPC (Python: spotpick-<zone>). */
export function ecfVSwitchName(zone: string): string {
  return `ecf-${zone}`;
}

export const ECF_SECURITY_GROUP_NAME = "ecf-worker";
export const ECF_KEY_PAIR_NAME = "ecf-worker";
/** Marker for the single break-glass SSH rule; stale rules with this marker are revoked. */
export const BREAK_GLASS_RULE_DESCRIPTION = "ecf break-glass";

/**
 * Read a complete, bounded ingress snapshot before any security-group or
 * break-glass EIP mutation. Only an explicit empty NextToken is terminal.
 */
export async function readCompleteIngressSecurityGroupPermissions(
  clients: AliyunClients,
  input: { regionId: string; securityGroupId: string },
): Promise<SecurityGroupPermissionItem[]> {
  if (input.regionId.trim() === "" || input.securityGroupId.trim() === "") {
    throw new EcfError("validation", "Ingress readback requires explicit region and security-group identity");
  }
  const pageSize = 500;
  const maxPages = 20;
  const maxRules = 10_000;
  const seenTokens = new Set<string>();
  const permissions: SecurityGroupPermissionItem[] = [];
  let nextToken: string | undefined;
  let completeIngressReadback = false;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const page = await clients.ecs.describeSecurityGroupAttribute({
      regionId: input.regionId,
      securityGroupId: input.securityGroupId,
      direction: "ingress",
      maxResults: pageSize,
      ...(nextToken === undefined ? {} : { nextToken }),
    });
    if (page.regionId !== input.regionId || page.securityGroupId !== input.securityGroupId) {
      throw new EcfError("validation", "Ingress page identity did not match the requested security group");
    }
    if (!Array.isArray(page.permissions) || typeof page.nextToken !== "string") {
      throw new EcfError("validation", "Ingress readback omitted permissions or explicit terminal metadata");
    }
    if (permissions.length + page.permissions.length > maxRules) {
      throw new EcfError("validation", "Ingress readback exceeded the bounded rule budget");
    }
    for (const permission of page.permissions) {
      if (
        permission == null ||
        permission.direction !== "ingress" ||
        typeof permission.ipProtocol !== "string" ||
        permission.ipProtocol.trim() === "" ||
        typeof permission.portRange !== "string" ||
        permission.portRange.trim() === "" ||
        (permission.sourceCidrIp != null && typeof permission.sourceCidrIp !== "string") ||
        (permission.description != null && typeof permission.description !== "string")
      ) {
        throw new EcfError("validation", "Ingress readback returned a malformed or non-ingress rule");
      }
    }
    permissions.push(...page.permissions);

    if (page.nextToken === "") {
      completeIngressReadback = true;
      break;
    }
    if (page.nextToken.trim() === "" || page.nextToken.length > 4096 || seenTokens.has(page.nextToken)) {
      throw new EcfError("validation", "Ingress readback returned a malformed or repeated pagination token");
    }
    seenTokens.add(page.nextToken);
    nextToken = page.nextToken;
  }

  if (!completeIngressReadback) {
    throw new EcfError("validation", "Ingress readback exhausted its page budget before completion");
  }
  return permissions;
}

// ---------------------------------------------------------------------------
// Minimal IPv4 CIDR math (dependency-free port of the Python ipaddress use)
// ---------------------------------------------------------------------------

export interface Ipv4Cidr {
  /** Network address as an unsigned 32-bit integer (masked to the prefix). */
  base: number;
  prefix: number;
}

export function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

export function intToIpv4(value: number): string {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".");
}

export function parseIpv4Cidr(cidr: string): Ipv4Cidr | null {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(cidr.trim());
  if (!m) return null;
  const ip = ipv4ToInt(m[1] as string);
  const prefix = Number(m[2]);
  if (ip === null || prefix > 32) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { base: (ip & mask) >>> 0, prefix };
}

export function cidrsOverlap(a: Ipv4Cidr, b: Ipv4Cidr): boolean {
  const prefix = Math.min(a.prefix, b.prefix);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return ((a.base & mask) >>> 0) === ((b.base & mask) >>> 0);
}

/**
 * First free /24 inside `vpcCidr` that starts with "172.30." and does not
 * overlap any of `takenCidrs` — faithful port of the Python rule
 * (ipaddress.ip_network(vpc.cidr).subnets(new_prefix=24) filtered by
 * overlap + the 172.30. prefix). Returns null when there is no candidate.
 */
export function findFreeSubnet24(vpcCidr: string, takenCidrs: readonly string[]): string | null {
  const vpc = parseIpv4Cidr(vpcCidr);
  // Guard against absurd enumeration (a /8 default VPC would mean 65k /24s).
  if (!vpc || vpc.prefix > 24 || vpc.prefix < 8) return null;
  const taken: Ipv4Cidr[] = [];
  for (const c of takenCidrs) {
    const parsed = parseIpv4Cidr(c);
    if (parsed) taken.push(parsed);
  }
  const count = 2 ** (24 - vpc.prefix);
  for (let i = 0; i < count; i++) {
    const base = (vpc.base + i * 256) >>> 0;
    const cidr = `${intToIpv4(base)}/24`;
    if (!cidr.startsWith("172.30.")) continue;
    if (taken.some((t) => cidrsOverlap({ base, prefix: 24 }, t))) continue;
    return cidr;
  }
  return null;
}

// ---------------------------------------------------------------------------
// ensureVSwitch
// ---------------------------------------------------------------------------

export interface EnsureVSwitchOptions {
  deployment: string;
  /** Poll cadence while waiting for the new vSwitch to become Available. */
  sleeper?: Sleeper;
  /** Python polled 30 × 2s for Available. */
  waitAttempts?: number;
  waitIntervalMs?: number;
}

export interface EnsureVSwitchResult {
  vpcId: string;
  vSwitchId: string;
  cidrBlock?: string;
  created: boolean;
}

/**
 * An ECF vSwitch in the region's default VPC for `zone`; zones without one
 * cannot launch anything. Reuses the ecf-named vSwitch when present.
 */
export async function ensureVSwitch(
  clients: AliyunClients,
  region: string,
  zone: string,
  opts: EnsureVSwitchOptions,
): Promise<EnsureVSwitchResult> {
  const sleeper = opts.sleeper ?? defaultSleeper;
  const waitAttempts = opts.waitAttempts ?? 30;
  const waitIntervalMs = opts.waitIntervalMs ?? 2000;

  const { vpcs } = await clients.ecs.describeVpcs({ regionId: region, isDefault: true });
  const vpc = vpcs[0];
  if (!vpc) throw new EcfError("provider_error", `${region} has no default VPC`);

  const name = ecfVSwitchName(zone);
  const { vSwitches } = await clients.ecs.describeVSwitches({ regionId: region, vpcId: vpc.vpcId });
  const existing = vSwitches.find((s) => s.vSwitchName === name && s.zoneId === zone);
  if (existing) return { vpcId: vpc.vpcId, vSwitchId: existing.vSwitchId, created: false };

  const taken = vSwitches.map((s) => s.cidrBlock).filter((c): c is string => typeof c === "string");
  const cidrBlock = findFreeSubnet24(vpc.cidrBlock ?? "", taken);
  if (!cidrBlock) {
    throw new EcfError(
      "provider_error",
      `no free 172.30.x.0/24 for zone ${zone} within VPC ${vpc.vpcId} (${vpc.cidrBlock ?? "no cidr"})`,
    );
  }

  const { vSwitchId } = await clients.vpc.createVSwitch({
    regionId: region,
    zoneId: zone,
    vpcId: vpc.vpcId,
    cidrBlock,
    vSwitchName: name,
    description: "created by ECF",
    tags: toTagItems(managedLabels({ deployment: opts.deployment })),
    clientToken: randomUUID(),
  });

  // Wait until Available (Python: 30 × 2s poll).
  for (let attempt = 0; attempt < waitAttempts; attempt++) {
    const polled = await clients.ecs.describeVSwitches({ regionId: region, vSwitchId });
    if (polled.vSwitches[0]?.status === "Available") break;
    await sleeper(waitIntervalMs);
  }
  return { vpcId: vpc.vpcId, vSwitchId, cidrBlock, created: true };
}

// ---------------------------------------------------------------------------
// ensureSecurityGroup
// ---------------------------------------------------------------------------

export interface EnsureSecurityGroupOptions {
  deployment: string;
  /** Group name (default ecf-worker). Only ECF-tagged groups are ever reused. */
  name?: string;
  /**
   * Optional break-glass SSH (§10.1): allow 22/tcp from exactly this IPv4 and
   * revoke stale ECF break-glass rules for other IPs (VPN egress rotates).
   */
  breakGlassIp?: string;
}

export interface EnsureSecurityGroupResult {
  securityGroupId: string;
  created: boolean;
  /** Stale break-glass source CIDRs that were revoked. */
  revokedStaleRules: string[];
  warnings: string[];
}

/**
 * ECF's own security group: outbound-only by default — NO inbound rules at all
 * (§10.1/§11: workers are outbound-only, control flow is outbound mTLS).
 * Untagged groups are never reused (D4).
 */
export async function ensureSecurityGroup(
  clients: AliyunClients,
  region: string,
  vpcId: string,
  opts: EnsureSecurityGroupOptions,
): Promise<EnsureSecurityGroupResult> {
  const name = opts.name ?? ECF_SECURITY_GROUP_NAME;
  const warnings: string[] = [];
  const revokedStaleRules: string[] = [];

  // Server-side tag filter: only groups managed by THIS deployment are reuse candidates.
  const { securityGroups } = await clients.ecs.describeSecurityGroups({
    regionId: region,
    vpcId,
    securityGroupName: name,
    tagFilters: [
      { key: EcfLabel.managed, value: "true" },
      { key: EcfLabel.deployment, value: opts.deployment },
    ],
  });
  let securityGroupId = securityGroups.find((g) => g.securityGroupName === name)?.securityGroupId;
  let created = false;
  if (!securityGroupId) {
    const createdGroup = await clients.ecs.createSecurityGroup({
      regionId: region,
      vpcId,
      securityGroupName: name,
      description: "ECF worker group: outbound-only, no inbound (PRD §10.1)",
      tags: toTagItems(managedLabels({ deployment: opts.deployment })),
      clientToken: randomUUID(),
    });
    securityGroupId = createdGroup.securityGroupId;
    created = true;
  }

  if (opts.breakGlassIp) {
    const cidr = `${opts.breakGlassIp}/32`;
    const permissions = await readCompleteIngressSecurityGroupPermissions(clients, {
      regionId: region,
      securityGroupId,
    });
    const sshRules = permissions.filter((p) => p.portRange === "22/22" && p.ipProtocol === "tcp");
    if (!sshRules.some((p) => p.sourceCidrIp === cidr)) {
      await clients.ecs.authorizeSecurityGroup({
        regionId: region,
        securityGroupId,
        ipProtocol: "tcp",
        portRange: "22/22",
        sourceCidrIp: cidr,
        description: BREAK_GLASS_RULE_DESCRIPTION,
      });
    }
    // Revoke only OUR stale break-glass rules — never rules we did not create.
    for (const rule of sshRules) {
      if (rule.description !== BREAK_GLASS_RULE_DESCRIPTION) continue;
      if (!rule.sourceCidrIp || rule.sourceCidrIp === cidr) continue;
      try {
        await clients.ecs.revokeSecurityGroup({
          regionId: region,
          securityGroupId,
          ipProtocol: "tcp",
          portRange: "22/22",
          sourceCidrIp: rule.sourceCidrIp,
        });
        revokedStaleRules.push(rule.sourceCidrIp);
      } catch (err) {
        warnings.push(`could not revoke stale break-glass rule ${rule.sourceCidrIp}: ${apiErrorMessage(err)}`);
      }
    }
  }
  return { securityGroupId, created, revokedStaleRules, warnings };
}

// ---------------------------------------------------------------------------
// ensureKeyPair
// ---------------------------------------------------------------------------

export interface EnsureKeyPairOptions {
  deployment: string;
  name?: string;
}

/**
 * Import `publicKey` under a stable name when absent (Python: ensure_key_pair).
 * The private key never leaves the control host (§16.2/P9). Returns the name
 * to pass as spec.key_pair_name.
 */
export async function ensureKeyPair(
  clients: AliyunClients,
  region: string,
  publicKey: string,
  opts: EnsureKeyPairOptions,
): Promise<string> {
  const name = opts.name ?? ECF_KEY_PAIR_NAME;
  const { keyPairs } = await clients.ecs.describeKeyPairs({ regionId: region, keyPairName: name });
  if (keyPairs.length === 0) {
    await clients.ecs.importKeyPair({
      regionId: region,
      keyPairName: name,
      publicKeyBody: publicKey,
      tags: toTagItems(managedLabels({ deployment: opts.deployment })),
    });
  }
  return name;
}

 
// ---------------------------------------------------------------------------
// v0.6.3 C02 — deterministic Cell-scoped ingress reconciliation (no I/O).
// ---------------------------------------------------------------------------

/**
 * Derive an auditable diff for a shared Cell security group.  This function
 * NEVER modifies a live SG: a separate trusted controller must first verify
 * the SG's managed-by/deployment ownership and read back an authoritative,
 * complete ingress listing.  Those facts are explicit mandatory inputs;
 * a failed/partial provider read must not become an accidental mass revoke.
 *
 * Only rules tagged with THIS Cell's exact description can be revoked. A
 * per-worker release must never call this Cell-scoped reconciler. Unknown or
 * foreign rules are retained; a conflicting foreign rule fails closed.
 */
export interface CellIngressReconcileInput {
  readonly regionId: string;
  readonly securityGroupId: string;
  readonly cellId: string;
  readonly plan: CellSecurityGroupPlan;
  readonly existing: readonly SecurityGroupPermissionItem[];
  readonly ownershipConfirmed: boolean;
  readonly completeIngressReadback: boolean;
}

export interface CellIngressReconcileDiff {
  readonly authorize: readonly SecurityGroupRuleParams[];
  readonly revoke: readonly SecurityGroupRuleParams[];
  readonly marker: string;
}

const CELL_ALLOWED_INGRESS_BLOCKS = [
  "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
] as const;

function isCellPrivateSource(cidr: string): boolean {
  const net = parseIpv4Cidr(cidr);
  if (net == null) return false;
  return CELL_ALLOWED_INGRESS_BLOCKS.some((block) => {
    const privateNet = parseIpv4Cidr(block)!;
    return net.prefix >= privateNet.prefix && cidrsOverlap(net, privateNet);
  });
}

function cellPortRange(raw: string | null | undefined): string {
  if (raw == null) throw new EcfError("validation", "Cell proxy ingress requires TCP/UDP port");
  const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(raw);
  if (!match) throw new EcfError("validation", "Cell proxy ingress requires numeric bounded port/range");
  const start = Number(match[1]);
  const end = Number(match[2] ?? match[1]);
  if (start < 1 || end > 65535 || start > end) {
    throw new EcfError("validation", "Cell proxy ingress port/range exceeds 1..65535");
  }
  return `${start}/${end}`;
}

function cellIngressKey(rule: Pick<SecurityGroupRuleParams, "ipProtocol" | "portRange" | "sourceCidrIp">): string {
  return `${rule.ipProtocol}|${rule.portRange}|${rule.sourceCidrIp}`;
}

export function planCellScopedIngressReconcile(input: CellIngressReconcileInput): CellIngressReconcileDiff {
  if (!input.ownershipConfirmed || !input.completeIngressReadback) {
    throw new EcfError("validation", "Cell SG reconcile requires verified ownership and complete ingress readback");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.cellId) ||
      input.regionId.trim() === "" || input.securityGroupId.trim() === "" ||
      input.plan.securityGroupId !== input.securityGroupId) {
    throw new EcfError("validation", "Cell SG reconcile identity mismatch");
  }
  const marker = `ecf-cell-proxy:${input.cellId}`;
  const desired = new Map<string, SecurityGroupRuleParams>();
  for (const rule of input.plan.ingressRules) {
    if (rule.protocol !== "tcp" && rule.protocol !== "udp") {
      throw new EcfError("validation", "Cell proxy ingress must be TCP or UDP");
    }
    if (!isCellPrivateSource(rule.source)) {
      throw new EcfError("validation", "Cell proxy ingress source must be an explicit private IPv4 CIDR");
    }
    const p: SecurityGroupRuleParams = {
      regionId: input.regionId,
      securityGroupId: input.securityGroupId,
      ipProtocol: rule.protocol,
      portRange: cellPortRange(rule.portRange),
      sourceCidrIp: rule.source,
      description: marker,
    };
    const key = cellIngressKey(p);
    if (desired.has(key)) throw new EcfError("validation", "duplicate Cell proxy ingress rule");
    desired.set(key, p);
  }

  const existingOwned = new Map<string, SecurityGroupRuleParams>();
  const existingForeign = new Set<string>();
  for (const permission of input.existing) {
    if (permission.ipProtocol == null || permission.portRange == null ||
        permission.sourceCidrIp == null) {
      // Unknown readback shape is not safe to reconcile destructively.
      throw new EcfError("validation", "incomplete Cell SG ingress rule shape");
    }
    // A mixed-direction or truncated provider listing cannot prove what is
    // currently installed. The caller must supply ingress-only readback.
    if (permission.direction != null && permission.direction.toLowerCase() !== "ingress") {
      throw new EcfError("validation", "Cell SG reconcile cannot consume non-ingress readback");
    }
    const p: SecurityGroupRuleParams = {
      regionId: input.regionId,
      securityGroupId: input.securityGroupId,
      ipProtocol: permission.ipProtocol.toLowerCase(),
      portRange: permission.portRange,
      sourceCidrIp: permission.sourceCidrIp,
      description: permission.description ?? undefined,
    };
    const key = cellIngressKey(p);
    if (p.description === marker) {
      if (existingOwned.has(key)) {
        throw new EcfError("validation", "duplicate Cell-owned SG ingress readback cannot be reconciled safely");
      }
      existingOwned.set(key, p);
    } else {
      existingForeign.add(key);
    }
  }
  for (const key of desired.keys()) {
    if (existingForeign.has(key)) {
      throw new EcfError("validation", "Cell desired ingress collides with a foreign-owned SG rule");
    }
  }
  return {
    marker,
    authorize: [...desired].filter(([key]) => !existingOwned.has(key)).map(([, p]) => p)
      .sort((a, b) => cellIngressKey(a).localeCompare(cellIngressKey(b))),
    revoke: [...existingOwned].filter(([key]) => !desired.has(key)).map(([, p]) => p)
      .sort((a, b) => cellIngressKey(a).localeCompare(cellIngressKey(b))),
  };
}


/**
 * Explicit provider execution boundary for Cell-scoped SG reconciliation.
 * Never call this from per-lease cleanup. The SG must be read back through a
 * deployment-tagged, VPC-filtered inventory before any cloud mutation.
 *
 * The function deliberately reads (and validates) the whole ingress list
 * before a single authorize/revoke. Failure at any stage propagates; no
 * partial provider readback is treated as an empty SG and no foreign rule is
 * silently adopted. Tests inject a fake AliyunClient.
 */
export interface ReconcileCellSecurityGroupInput {
  readonly regionId: string;
  readonly vpcId: string;
  readonly deployment: string;
  readonly securityGroupId: string;
  readonly cellId: string;
  readonly plan: CellSecurityGroupPlan;
}

export async function reconcileCellSecurityGroupIngress(
  clients: AliyunClients,
  input: ReconcileCellSecurityGroupInput,
): Promise<CellIngressReconcileDiff> {
  if ([input.regionId, input.vpcId, input.deployment, input.securityGroupId].some((x) => x.trim() === "")) {
    throw new EcfError("validation", "Cell SG reconcile requires explicit region/VPC/deployment/SG identity");
  }
  if (input.plan.securityGroupId !== input.securityGroupId) {
    throw new EcfError("validation", "Cell SG reconcile plan must pin the same SG");
  }
  // Never synthesize a Cell SG from provider defaults and never reuse any
  // unmanaged/shared SG without this deployment's actual managed tags.
  const { securityGroups } = await clients.ecs.describeSecurityGroups({
    regionId: input.regionId,
    vpcId: input.vpcId,
    tagFilters: [
      { key: EcfLabel.managed, value: "true" },
      { key: EcfLabel.deployment, value: input.deployment },
    ],
  });
  if (!securityGroups.some((group) => group.securityGroupId === input.securityGroupId)) {
    throw new EcfError("validation", "Cell security group is not owned by this deployment/VPC");
  }
  const permissions = await readCompleteIngressSecurityGroupPermissions(clients, {
    regionId: input.regionId,
    securityGroupId: input.securityGroupId,
  });
  const diff = planCellScopedIngressReconcile({
    regionId: input.regionId,
    securityGroupId: input.securityGroupId,
    cellId: input.cellId,
    plan: input.plan,
    existing: permissions,
    ownershipConfirmed: true,
    completeIngressReadback: true,
  });
  // Addition first preserves the old private listener when an authorization
  // fails, and deletion is restricted by the Cell marker in the prior diff.
  for (const rule of diff.authorize) await clients.ecs.authorizeSecurityGroup(rule);
  for (const rule of diff.revoke) await clients.ecs.revokeSecurityGroup(rule);
  return diff;
}
