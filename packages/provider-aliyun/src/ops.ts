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
import { apiErrorMessage, toTagItems } from "./client.ts";
import type { AliyunClients } from "./client.ts";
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
    const { permissions } = await clients.ecs.describeSecurityGroupAttribute({
      regionId: region,
      securityGroupId,
      direction: "ingress",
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
