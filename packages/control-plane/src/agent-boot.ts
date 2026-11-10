/**
 * CP-owned Cell agent-boot manifest publisher + pinned handler staging (#830).
 *
 * The image-side `ecf-agent-entry` (#825/PR #826) mounts the Cell NFS, waits
 * out the writer race for `/cell/agent-boot/<instance_id>.json` within its
 * boot budget, validates identity/kind/lease fields and dispatches to the
 * staged `/cell/agent-boot/handlers/<kind>.sh`. This module is the missing CP
 * producer half: once the provider-allocated instance id is persistently
 * Bound (initial acquire AND delayed Acquiring reconciliation), the manifest
 * is published ATOMICALLY (tmp → fsync → rename) into the Cell-owned NFS
 * store, the pinned handlers are staged with verified digests, and the
 * handler-written ACK artifact is projected as worker readiness (ready ≠
 * provider Running: only manifest-consumed + handler-started + probed
 * capabilities make a worker ready).
 *
 * Trust boundaries (#830 item 3): manifests carry ONLY identity/endpoint
 * refs — no cloud AK, DeepSeek key, SSH private key, MCP bearer or any
 * long-lived secret. Handlers are PINNED source constants; staging verifies
 * the written bytes' sha256 against the pinned digest and the 0755 mode, so
 * an arbitrarily rewritten NFS handler is restaged, never trusted.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { EcfError } from "@ecf/contracts";
import { defaultClock } from "./config.ts";
import type { Clock } from "./config.ts";

/** The only handler kinds with an actual implementation (#830 item 3). */
export const AGENT_BOOT_KINDS = ["woodpecker-agent", "zcode-llm-agent", "cell-runtime"] as const;
export type AgentBootKind = (typeof AGENT_BOOT_KINDS)[number];

const KIND_SET: ReadonlySet<string> = new Set(AGENT_BOOT_KINDS);

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const ENDPOINT_REF = /^[A-Za-z0-9.][A-Za-z0-9._-]*:[0-9]{1,5}$/;
/** One authorized_keys PUBLIC line; never private material. */
const SSH_PUBLIC_KEY = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp[0-9]+) [A-Za-z0-9+/=]{40,}(?: [A-Za-z0-9@.+_-]{1,64})?$/;

/** Manifest payload — identity/endpoint refs only, never credentials. */
export interface AgentBootManifest {
  instance_id: string;
  kind: AgentBootKind;
  lease_id: string;
  node_image_revision_id: string;
  epoch: number;
  published_at: string;
  /** Optional Cell HTTPS proxy endpoint ref (host:port) probed by handlers. */
  cell_proxy_endpoint: string | null;
  /** Optional Cell SSH endpoint ref (host:port) probed by handlers. */
  cell_ssh_endpoint: string | null;
  /**
   * Operator SSH PUBLIC management key (one authorized_keys line, from the
   * same trusted config the legacy user-data path uses). PUBLIC material
   * only — the handler installs it for worker admission (#637 E1); a fresh
   * worker gets a fresh host key, so every login is host-key-pinned TOFU.
   */
  ssh_public_key: string | null;
}

export type AgentBootPublishResult =
  | { published: true; path: string }
  | { published: false; reason: "stale-manifest-for-instance" | "invalid-input"; message: string };

/** Handler ACK readiness projection (written by the staged handler on NFS). */
export interface AgentBootReadiness {
  ready: boolean;
  /** Lease the ACK names — a mismatch against the live lease is stale identity. */
  lease_id: string | null;
  kind: string;
  handler_started_at: string | null;
  heartbeat_at: string | null;
  capabilities: Record<string, string>;
  /** Seconds since heartbeat_at (null when no heartbeat was ever written). */
  heartbeat_age_seconds: number | null;
}

export interface AgentBootPublisherDeps {
  /** Local path of the Cell-owned NFS export root (e.g. /export/cell). */
  root: string;
  /** Kind assigned to non-woodpecker image-pinned leases. */
  defaultKind: AgentBootKind;
  clock?: Clock;
  /** Optional endpoint refs copied into manifests (validated, no credentials). */
  cellProxyEndpoint?: string | null;
  cellSshEndpoint?: string | null;
}

/**
 * Narrow no-secrets gate (same shape as the A02 NFS-root scanner): a manifest
 * is identity material — any credential-shaped key or PEM/AKIA-looking value
 * is a programming error and fails closed before any NFS byte is written.
 */
const SECRET_KEY_PATTERN = /^(.*_)?(api[_-]?key|secret|token|password|private[_-]?key|access[_-]?key)$/i;
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /BEGIN [A-Z ]*PRIVATE KEY/,
  /BEGIN RSA/,
  /BEGIN OPENSSH/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

function assertNoSecretMaterial(value: unknown, seen: Set<object>): void {
  if (typeof value === "string") {
    for (const pattern of SECRET_VALUE_PATTERNS) {
      if (pattern.test(value)) {
        throw new EcfError("validation", "agent-boot manifest embeds key material — manifests carry identity/endpoint refs only");
      }
    }
    return;
  }
  if (typeof value !== "object" || value === null) return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (nested != null && SECRET_KEY_PATTERN.test(key)) {
      throw new EcfError("validation", `agent-boot manifest field '${key}' is credential-shaped — never persisted to the Cell NFS`);
    }
    assertNoSecretMaterial(nested, seen);
  }
}

/** Atomic bounded write: tmp file → fsync → rename (crash never lands partial bytes). */
function atomicWrite(path: string, bytes: string, mode: 0o644 | 0o755): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const fd = openSync(tmp, "wx", mode);
  try {
    writeSync(fd, bytes, 0, "utf8");
    fsyncSync(fd);
  } catch (error) {
    // a failed write never leaves a partial tmp behind for a reader to race
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
    rmSync(tmp, { force: true });
    throw error;
  }
  closeSync(fd);
  renameSync(tmp, path);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Pinned handler scripts (POSIX ash; the #825 image ships busybox + Node 24).
// Same discipline as the image entry script: every retry uses `if` — never
// `[ ... ] && cmd` — because a false test as the last command of a compound
// under `set -eu` would exit the handler silently.
// ---------------------------------------------------------------------------

function agentHandlerScript(kind: AgentBootKind, readyGate: string, probeLines: string[]): string {
  return [
    "#!/bin/sh",
    `# ecf agent handler (${kind}) — CP-pinned (#830). ACK + capability probes + heartbeat.`,
    "# Written atomically by the control plane; a rewritten copy is restaged, never trusted.",
    "set -eu",
    'LOG=/var/log/ecf-agent-handler.log',
    `log(){ echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" >>"$LOG" 2>&1 || true; echo "[ecf-handler-${kind}] $*" >/dev/console 2>&1 || true; }`,
    'fatal(){ log "FATAL $*"; exit 1; }',
    "",
    'MANIFEST="${1:-}"',
    'if [ -z "$MANIFEST" ] || [ ! -f "$MANIFEST" ]; then fatal "manifest missing: $MANIFEST"; fi',
    'jsonget(){ node -e \'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(m[process.argv[2]]??""))\' "$MANIFEST" "$1"; }',
    `IID=$(jsonget instance_id); LEASE=$(jsonget lease_id); KIND=$(jsonget kind)`,
    `if [ -z "$IID" ] || [ -z "$LEASE" ] || [ "$KIND" != "${kind}" ]; then fatal "manifest identity/kind mismatch"; fi`,
    'case "$IID" in *[!A-Za-z0-9._-]*) fatal "unsafe instance id";; esac',
    'case "$LEASE" in *[!A-Za-z0-9._-]*) fatal "unsafe lease id";; esac',
    "# operator PUBLIC management key from the manifest — worker admission (#637 E1).",
    'SSHKEY=$(jsonget ssh_public_key)',
    'if [ -n "$SSHKEY" ]; then',
    '  if printf \'%s\' "$SSHKEY" | grep -Eq \'^[A-Za-z0-9@.+/_ =:-]+$\' && printf \'%s\' "$SSHKEY" | grep -Eq \'(^| )(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp[0-9]+) \'; then',
    '    if mkdir -p /root/.ssh; then chmod 700 /root/.ssh; printf \'%s\\n\' "$SSHKEY" > /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys && log "ssh public key installed"; fi',
    '  else',
    '    fatal "ssh_public_key failed the public-line charset gate"',
    '  fi',
    'fi',
    "",
    "# capability probes — ready is ONLY these real checks, never provider Running.",
    'NFSOK=no; PROBE="/cell/agent-state/.ecf-probe-$IID"',
    'if mkdir -p /cell/agent-state 2>/dev/null; then if echo probe >"$PROBE" 2>/dev/null; then if rm -f "$PROBE" 2>/dev/null; then NFSOK=yes; fi; fi; fi',
    'PROXY_EP=$(jsonget cell_proxy_endpoint); PROXY=not-configured',
    'if [ -n "$PROXY_EP" ]; then',
    '  PH=${PROXY_EP%%:*}; PP=${PROXY_EP##*:}',
    '  if nc -w 5 -z "$PH" "$PP" 2>/dev/null; then PROXY=ok; else PROXY=unreachable; fi',
    'fi',
    'SSH_EP=$(jsonget cell_ssh_endpoint); SSHPROBE=not-configured',
    'if [ -n "$SSH_EP" ]; then',
    '  SH=${SSH_EP%%:*}; SP=${SSH_EP##*:}',
    '  if nc -w 5 -z "$SH" "$SP" 2>/dev/null; then SSHPROBE=ok; else SSHPROBE=unreachable; fi',
    'fi',
    ...probeLines,
    "",
    "READY=yes",
    'if [ "$NFSOK" != yes ]; then READY=no; fi',
    ...readyGate.split("\n").filter((line) => line.length > 0),
    "",
    "# ACK artifact — the CP readiness projection reads exactly this file.",
    'ACKDIR=/cell/agent-boot/ack; mkdir -p "$ACKDIR" 2>/dev/null || fatal "cannot mkdir $ACKDIR"',
    'STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    'RD=false; if [ "$READY" = yes ]; then RD=true; fi',
    ackWriterLine(kind),
    "write_ack || fatal 'ack write failed'",
    'log "ack written (ready=$READY nfs=$NFSOK proxy=$PROXY ssh=$SSHPROBE)"',
    "",
    "# heartbeat: a live handler keeps heartbeat_at current until the lease ends.",
    "while :; do",
    "  sleep 30",
    "  if write_ack; then :; else log 'heartbeat write failed'; fi",
    "done",
    "",
  ].join("\n");
}

const ZCODE_PROBE = [
  "ZCODE=no",
  "# A command in PATH is not proof of a working AppImage (FUSE/glibc may be absent).",
  "# Bound the launch probe: a hung CLI must never make the worker READY.",
  'if command -v zcode >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1; then',
  '  if timeout 15 zcode --version >/dev/null 2>&1; then ZCODE=yes; fi',
  "fi",
].join("\n");

/**
 * The ACK writer line: printf-serialized JSON (ids are charset-sanitized in
 * the handler, so no shell/JSON injection surface), written to a dot-tmp and
 * mv'd into place — readers never observe a partial ACK.
 */
function ackWriterLine(kind: AgentBootKind): string {
  const zcode = kind === "zcode-llm-agent" ? `,\\"zcode_cli\\":\\"$ZCODE\\"` : "";
  return `write_ack(){ printf '%s\\n' "{\\"instance_id\\":\\"$IID\\",\\"lease_id\\":\\"$LEASE\\",\\"kind\\":\\"${kind}\\",\\"ready\\":$RD,\\"capabilities\\":{\\"nfs_rw\\":\\"$NFSOK\\",\\"proxy_connect\\":\\"$PROXY\\",\\"ssh_endpoint\\":\\"$SSHPROBE\\"${zcode}},\\"handler_started_at\\":\\"$STARTED\\",\\"heartbeat_at\\":\\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\\"}" > "$ACKDIR/.$IID.tmp" && mv -f "$ACKDIR/.$IID.tmp" "$ACKDIR/$IID.json"; }`;
}

/** The three pinned handlers, in-source and digest-frozen at module load. */
function pinnedHandlers(): ReadonlyArray<{ kind: AgentBootKind; script: string }> {
  return [
    {
      kind: "woodpecker-agent",
      script: agentHandlerScript("woodpecker-agent", "", []),
    },
    {
      kind: "zcode-llm-agent",
      script: agentHandlerScript(
        "zcode-llm-agent",
        ['if [ "$ZCODE" != yes ]; then READY=no; fi', 'if [ "$PROXY" != ok ]; then READY=no; fi'].join("\n"),
        ZCODE_PROBE.split("\n"),
      ),
    },
    {
      kind: "cell-runtime",
      script: agentHandlerScript(
        "cell-runtime",
        ['if [ "$PROXY" = unreachable ]; then READY=no; fi'].join("\n"),
        [],
      ),
    },
  ];
}

/** sha256 of each pinned handler script (asserted by staging, exposed for audits). */
export function pinnedHandlerDigests(): Readonly<Record<AgentBootKind, string>> {
  const out = {} as Record<AgentBootKind, string>;
  for (const { kind, script } of pinnedHandlers()) out[kind] = sha256(script);
  return out;
}

export class AgentBootPublisher {
  readonly root: string;
  private readonly defaultKind: AgentBootKind;
  private readonly clock: Clock;
  private readonly cellProxyEndpoint: string | null;
  private readonly cellSshEndpoint: string | null;

  constructor(deps: AgentBootPublisherDeps) {
    if (typeof deps.root !== "string" || deps.root.length < 1) {
      throw new EcfError("validation", "agent_boot.root must be a non-empty path");
    }
    if (!KIND_SET.has(deps.defaultKind)) {
      throw new EcfError("validation", `agent_boot.default_kind must be one of: ${AGENT_BOOT_KINDS.join(", ")}`);
    }
    for (const [label, endpoint] of [["cell_proxy_endpoint", deps.cellProxyEndpoint], ["cell_ssh_endpoint", deps.cellSshEndpoint]] as const) {
      if (endpoint != null && endpoint !== "" && !ENDPOINT_REF.test(endpoint)) {
        throw new EcfError("validation", `agent_boot.${label} must be host:port without credentials`);
      }
    }
    this.root = deps.root;
    this.defaultKind = deps.defaultKind;
    this.clock = deps.clock ?? defaultClock;
    this.cellProxyEndpoint = deps.cellProxyEndpoint ?? null;
    this.cellSshEndpoint = deps.cellSshEndpoint ?? null;
  }

  /** Kind resolution: woodpecker-purpose leases get their own handler. */
  kindForLease(purpose: string | undefined): AgentBootKind {
    return purpose === "woodpecker" ? "woodpecker-agent" : this.defaultKind;
  }

  private manifestPath(instanceId: string): string {
    return join(this.root, "agent-boot", `${instanceId}.json`);
  }

  private ackPath(instanceId: string): string {
    return join(this.root, "agent-boot", "ack", `${instanceId}.json`);
  }

  /**
   * Publish one worker's bootstrap manifest atomically. Idempotent for the
   * same lease (delayed Acquiring reconciliation may republish); REFUSES to
   * overwrite a manifest a different lease already owns for the instance —
   * a provider id reuse is a stale-identity incident, never a silent swap.
   */
  publish(input: {
    instanceId: string;
    leaseId: string;
    nodeImageRevisionId: string;
    epoch: number;
    purpose?: string;
    /** Per-lease M05 PUBLIC management key from the frozen WorkerLaunchPlan. */
    sshPublicKey?: string | null;
  }): AgentBootPublishResult {
    const instanceId = input.instanceId?.trim() ?? "";
    const leaseId = input.leaseId?.trim() ?? "";
    const revisionId = input.nodeImageRevisionId?.trim() ?? "";
    if (!SAFE_ID.test(instanceId) || !SAFE_ID.test(leaseId) || !SAFE_ID.test(revisionId)) {
      return { published: false, reason: "invalid-input", message: "instance/lease/revision ids must match [A-Za-z0-9._-]" };
    }
    if (!Number.isSafeInteger(input.epoch) || input.epoch < 1) {
      return { published: false, reason: "invalid-input", message: "epoch must be an integer >= 1" };
    }
    const sshPublicKey = input.sshPublicKey != null && input.sshPublicKey !== "" ? input.sshPublicKey : null;
    if (sshPublicKey != null && !SSH_PUBLIC_KEY.test(sshPublicKey)) {
      return { published: false, reason: "invalid-input", message: "sshPublicKey must be ONE public authorized_keys line (no private material)" };
    }

    const manifest: AgentBootManifest = {
      instance_id: instanceId,
      kind: this.kindForLease(input.purpose),
      lease_id: leaseId,
      node_image_revision_id: revisionId,
      epoch: input.epoch,
      published_at: new Date(this.clock()).toISOString(),
      cell_proxy_endpoint: this.cellProxyEndpoint,
      cell_ssh_endpoint: this.cellSshEndpoint,
      ssh_public_key: sshPublicKey,
    };
    assertNoSecretMaterial(manifest, new Set());

    this.stageHandlers();

    const path = this.manifestPath(instanceId);
    const existing = this.readJsonIfExists(path);
    if (existing != null && typeof existing.lease_id === "string" && existing.lease_id !== leaseId) {
      return {
        published: false,
        reason: "stale-manifest-for-instance",
        message: `instance ${instanceId} already carries manifest for lease ${existing.lease_id}; refusing to swap to ${leaseId}`,
      };
    }

    mkdirSync(join(this.root, "agent-boot"), { recursive: true });
    atomicWrite(path, `${JSON.stringify(manifest, null, 2)}\n`, 0o644);
    return { published: true, path };
  }

  /**
   * Stage the pinned handlers under `<root>/agent-boot/handlers/`. Digest and
   * mode are verified on every call; a rewritten or de-permissioned file is
   * restaged from the pinned source, so worker-written handlers never win.
   */
  stageHandlers(): { staged: AgentBootKind[]; restaged: AgentBootKind[] } {
    const dir = join(this.root, "agent-boot", "handlers");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(this.root, "agent-boot", "ack"), { recursive: true });
    const staged: AgentBootKind[] = [];
    const restaged: AgentBootKind[] = [];
    for (const { kind, script } of pinnedHandlers()) {
      const path = join(dir, `${kind}.sh`);
      const digest = sha256(script);
      const current = existsSync(path) ? readFileSync(path, "utf8") : null;
      const modeOk = (() => {
        if (!existsSync(path)) return false;
        // Owner-executable bit is the boot requirement (0755 staged files).
        return (statSync(path).mode & 0o111) !== 0;
      })();
      if (current === script && modeOk) {
        staged.push(kind);
        continue;
      }
      atomicWrite(path, script, 0o755);
      const written = readFileSync(path, "utf8");
      if (sha256(written) !== digest) {
        throw new EcfError("internal", `staged handler ${kind}.sh digest mismatch after write`);
      }
      staged.push(kind);
      restaged.push(kind);
    }
    return { staged, restaged };
  }

  /** Handler-consumed readiness projection; null = no ACK yet (NOT_READY). */
  readiness(instanceId: string): AgentBootReadiness | { error: string } | null {
    const raw = this.readJsonIfExists(this.ackPath(instanceId));
    if (raw == null) return null;
    const ready = raw.ready === true;
    const capabilities: Record<string, string> = {};
    if (raw.capabilities != null && typeof raw.capabilities === "object" && !Array.isArray(raw.capabilities)) {
      for (const [key, value] of Object.entries(raw.capabilities as Record<string, unknown>)) {
        if (typeof value === "string") capabilities[key] = value;
      }
    }
    const heartbeatAt = typeof raw.heartbeat_at === "string" ? raw.heartbeat_at : null;
    let age: number | null = null;
    if (heartbeatAt != null) {
      const parsed = Date.parse(heartbeatAt);
      if (!Number.isNaN(parsed)) age = Math.max(0, Math.floor((Date.parse(this.clock()) - parsed) / 1000));
    }
    return {
      ready,
      lease_id: typeof raw.lease_id === "string" ? raw.lease_id : null,
      kind: typeof raw.kind === "string" ? raw.kind : "",
      handler_started_at: typeof raw.handler_started_at === "string" ? raw.handler_started_at : null,
      heartbeat_at: heartbeatAt,
      capabilities,
      heartbeat_age_seconds: age,
    };
  }

  /** Idempotent TTL/release cleanup: drop the manifest and ACK of one worker. */
  cleanup(instanceId: string): void {
    for (const path of [this.manifestPath(instanceId), this.ackPath(instanceId)]) {
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          try {
            rmSync(path, { force: true });
          } catch {
            // best-effort: a stale ack never blocks a release
          }
        }
      }
    }
  }

  /** Staged handler bytes are only trusted while the digest still matches. */
  verifyHandler(kind: AgentBootKind): boolean {
    const path = join(this.root, "agent-boot", "handlers", `${kind}.sh`);
    if (!existsSync(path)) return false;
    const digest = pinnedHandlerDigests()[kind];
    return sha256(readFileSync(path, "utf8")) === digest;
  }

  private readJsonIfExists(path: string): Record<string, unknown> | null {
    if (!existsSync(path)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (parsed != null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }
}
