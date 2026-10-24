/**
 * CQ05A (#566): public type declarations of the admin server, extracted
 * verbatim from server.ts (single definition site). Runtime values — the
 * Zod schemas — stay in server.ts with unchanged identity; this module is
 * type-only, so the extraction adds zero runtime import edges.
 */
import type { z } from "zod";
import type { V06ProductPageInput } from "./v06-product-page.ts";
import type { AdminServerConfigSchema, WoodpeckerSettingsSchema } from "./server.ts";

export type AdminServerConfig = z.infer<typeof AdminServerConfigSchema>;

/**
 * Runtime capabilities injected by the composition root (`ecf admin --dev`).
 * Keeping them as interfaces keeps @ecf/admin free of heavy workspace deps —
 * the CLI owns process/embedded-control-plane management and hands it in.
 */
export interface LocalNodeStatus {
  node_id: string;
  cpu: number;
  memory_gib: number;
  arch: string;
  running: boolean;
  started_at: string | null;
}

/** Starts/stops in-process worker agents on this machine (dev mode). */
export interface LocalNodeManager {
  list(): LocalNodeStatus[];
  start(input: { node_id: string; cpu: number; memory_gib: number; arch?: string }): Promise<LocalNodeStatus>;
  stop(node_id: string): Promise<void>;
}

export interface SelfTestCheck {
  name: string;
  pass: boolean;
  detail: string;
}

/** Runs the local end-to-end self-test and resolves with its checks. */
export type SelfTestFn = () => Promise<{ pass: boolean; checks: SelfTestCheck[] }>;

export type WoodpeckerSettings = z.infer<typeof WoodpeckerSettingsSchema>;

export interface CiScalerStatus {
  running: boolean;
  started_at: string | null;
  last_error: string | null;
  audit: string[];
}

/** Embedded CI autoscaler control (implemented by the CLI composition root). */
export interface CiScalerHandle {
  status(): CiScalerStatus;
  start(cfg: WoodpeckerSettings): Promise<void>;
  stop(): Promise<void>;
}

export interface NodeImageRevisionInfo {
  revision_id: string;
  created_at: string;
  build_source: string;
  notes: string;
  images: { provider: string; region: string; image_id: string }[];
}

export interface NodeImageBuild {
  id: string;
  provider: string;
  region: string;
  instance_id: string;
  name: string;
  image_id: string | null;
  state: "creating" | "available" | "failed";
  error: string | null;
  started_at: string;
  revision_id: string | null;
}

/** Node-image baking from running instances (implemented by the CLI root). */
export interface NodeImageAdminHandle {
  revisions(): NodeImageRevisionInfo[];
  activeRevisionId(): string | null;
  builds(): NodeImageBuild[];
  buildFromInstance(input: { provider: string; region: string; instance_id: string; name: string; notes?: string }): Promise<NodeImageBuild>;
  /**
   * ⑥ One-click full bake: launch a THROWAWAY instance from the active
   * revision (or a given base image), let its user-data customization run,
   * snapshot it into a new image, register + activate the revision, and
   * release the instance. Entirely from the admin UI.
   */
  bakeFull(input: {
    provider: string;
    region: string;
    zone?: string;
    name: string;
    notes?: string;
    /** Extra cloud-init shell appended to the instance user-data (e.g. install agents). */
    script?: string;
    /** How long to wait for the script before snapshotting (default 5 min). */
    waitSeconds?: number;
  }): Promise<NodeImageBuild>;
  /** Register an existing cloud image id (public or baked) for elastic launches. */
  register(input: { provider: string; region: string; image_id: string; notes?: string; activate?: boolean }): Promise<NodeImageRevisionInfo>;
}

export interface MarketOfferInfo {
  instance_type: string;
  vcpu: number;
  memory_gib: number;
  billing: string;
  price_per_hour: number;
  currency: string;
  interruption_rate: number | null;
}

export interface MarketRegionSnapshot {
  provider: string;
  region: string;
  offers: number;
  top: MarketOfferInfo[];
  error: string | null;
}

/** One history point per completed poll round: cheapest spot price per provider×region. */
export interface MarketHistoryPoint {
  at: string;
  regions: { provider: string; region: string; min_spot: number | null }[];
}

export interface MarketPollerStatus {
  running: boolean;
  intervalMs: number;
  runs: number;
  lastRunAt: string | null;
  lastError: string | null;
  durationMs: number | null;
  regions: MarketRegionSnapshot[];
  /** 每轮一条,环形缓冲,最多 200 条。 */
  history?: MarketHistoryPoint[];
}

/** Periodic provider×region offer polling (报价 page, implemented by the CLI root). */
export interface MarketPollerHandle {
  status(): MarketPollerStatus;
  start(intervalMs: number): void;
  stop(): void;
  pollNow(): Promise<void>;
}

/** Live cloud state of one instance (② detail page). */
export interface InstanceProbeHandle {
  observe(input: { provider: string; region: string; lease_id: string; instance_id: string }): Promise<{
    status: string;
    private_ip: string | null;
    public_ip: string | null;
    interrupt_at: string | null;
    message: string | null;
  }>;
}

/** Browser terminal into a worker, relayed by the admin host (① web SSH). */
export interface WebSshSessionInfo {
  slot: number;
  url: string;
  user: string;
  pass: string;
  expiresAt: string;
}

export interface WebSshHandle {
  open(input: { provider: string; region: string; lease_id: string; instance_id: string }): Promise<WebSshSessionInfo>;
  list(): { slot: number; lease_id: string; instance_id: string; idleSeconds: number }[];
  close(leaseId: string): void;
}

/** Temporary break-glass SSH to a running elastic instance (§10.1). */
export interface SshAccessControl {
  open(input: { provider: string; region: string; lease_id: string; instance_id: string; source_ip: string }): Promise<{ publicIp: string | null; port: number; eipAttached: boolean }>;
  close(input: { provider: string; region: string; lease_id: string; instance_id: string }): Promise<void>;
}

/** Multiple break-glass SSH keys, one default (implemented by the CLI root). */
export interface SshKeyHandle {
  list(): { name: string; publicKey: string; source: "manual" | "env"; isDefault: boolean }[];
  add(name: string, publicKey: string): Promise<void>;
  remove(name: string): Promise<void>;
  setDefault(name: string | null): Promise<void>;
  resolvePublicKey(name?: string): string | undefined;
}

export interface AdminRuntime {
  /** Control plane runs embedded in the same process (dev). */
  embedded?: boolean;
  /** Active elastic providers, marked real cloud vs simulated. */
  providers?: { name: string; real: boolean }[];
  localNodes?: LocalNodeManager;
  selfTest?: SelfTestFn;
  ciScaler?: CiScalerHandle;
  nodeImages?: NodeImageAdminHandle;
  sshAccess?: SshAccessControl;
  sshKeys?: SshKeyHandle;
  marketPoller?: MarketPollerHandle;
  webSsh?: WebSshHandle;
  instanceProbe?: InstanceProbeHandle;
  /** X01: already-authorized, secret-free v0.6 projection facts. */
  v06Projection?: () => V06ProductPageInput;
}
