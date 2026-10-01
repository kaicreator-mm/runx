/**
 * INT001 E3-2 convergence — WORKER-HOST network provisioning (the authoritative
 * node-agent startup seam, chosen over an I001 image rebuild).
 *
 * N002 E3 finding E3-2 (registry-recorded, verify/v0.3-n002/.../identity.md):
 * the per-job netns gate reaches anything beyond LOCAL host delivery only with
 * host `net.ipv4.ip_forward=1` and a MASQUERADE rule for the 10.221.0.0/16 job
 * prefix (JOB_PREFIX in @ecf/network job-gate.ts); the bare I001 worker image
 * has neither and no pack owned provisioning — it was applied manually on the
 * E3 instance as "the production-expected host state" (e3 raw/27, raw/28).
 *
 * This module OWNS that state and converges it idempotently:
 *
 *   sysctl     net.ipv4.ip_forward = 1, applied now (`sysctl -w`) and persisted
 *              to /etc/sysctl.d/90-ecf-gate-forward.conf (survives reboot);
 *   nftables   table `ip ecf_nat`, chain `postrouting` (type nat hook
 *              postrouting priority srcnat; policy accept) with EXACTLY the
 *              E3-provisioned rule `ip saddr 10.221.0.0/16 oifname != "lo"
 *              masquerade`, labelled with the repo's nftables comment idiom
 *              (`ecf:job-nat`) so presence is verified structurally from the
 *              live `nft -j` readback — never assumed.
 *
 * Seam choice (disclosed to review): node-agent first-boot/startup instead of
 * the I001 image. The image is built ONCE and immutable (I001 provenance
 * chain); host network state is exactly the kind of drift-prone,
 * host-specific state that must be (re-)converged at every agent start and
 * re-verified before gate-dependent work — an image bake could not detect a
 * later reboot, a kernel reset, or an operator rule flush, and would have
 * reopened the frozen I001 chain. The injection script (scripts/inject-
 * alpine-local.sh) remains untouched by this pack.
 *
 * Fail-closed direction (INT-U2/INT-X1): a host that CANNOT be provisioned
 * must never run gate-dependent jobs. The real entrypoint (main.ts) converges
 * provisioning BEFORE the agent loop starts (fatal, clear error — the agent
 * never registers), and the gate boundary re-converges before EVERY gate
 * prepare (a refusal fails the assignment before any gate resource exists).
 * There is deliberately NO opt-out flag: an escape hatch would be a bypass
 * path. Detection-only hosts (no gate) never call this module.
 *
 * Honest seam (the F1 GateRuntime pattern): this Windows/host-agnostic
 * codebase CANNOT run real sysctl/nft here. The provisioner speaks exclusively
 * through the SAME injectable GateExecutor seam @ecf/network already defines
 * (production: HostCommandExecutor; tests: a scripted fake host). Real-kernel
 * proof of THIS module is VAL001-class; the E3 runs already proved the
 * provisioned STATE (ip_forward=1 + MASQUERADE) is what beyond-local delivery
 * requires.
 */
import { EcfError } from "@ecf/contracts";
import type { JobAssignment } from "@ecf/contracts";
import type { GateExecOptions, GateExecResult, GateExecutor } from "@ecf/network";
import type { GatePreparation, JobGateBoundary } from "./gate.ts";

// ---------------------------------------------------------------------------
// The converged host state (constants are the single source of truth)
// ---------------------------------------------------------------------------

/** RFC1918 job prefix dedicated to per-job veth links (@ecf/network JOB_PREFIX). */
export const JOB_PREFIX_CIDR = "10.221.0.0/16";
export const SYSCTL_KEY = "net.ipv4.ip_forward";
export const SYSCTL_PERSIST_PATH = "/etc/sysctl.d/90-ecf-gate-forward.conf";
export const NAT_TABLE = "ecf_nat";
export const NAT_CHAIN = "postrouting";
/** Repo nftables idiom (NFT_COMMENT style): labels OUR rule for exact readback. */
export const NAT_RULE_COMMENT = "ecf:job-nat";

/**
 * The ONE nft string-literal quoting point in this module (VAL001-1): argv sent
 * to nft's non-interactive parser carries NO shell, so a comment value with
 * parser-special characters (`:`) must arrive as a single argv element that
 * literally contains the double quotes — `nftQuoted("ecf:job-nat")` is the
 * 13-char token `"ecf:job-nat"`. nft stores the UNQUOTED `ecf:job-nat`, which
 * is exactly what the `nft -j` readback detector matches. Tests pin this argv
 * byte-for-byte (FakeHost models the strict parser); the kill-switch rules in
 * @ecf/network use the same embedded-quote idiom.
 */
export function nftQuoted(value: string): string {
  if (/^".*"$/.test(value)) return value; // idempotent for already-quoted values
  if (/["\\]/.test(value)) {
    // None of OUR constants contain quotes/backslash; refuse values that would
    // need escaping beyond the repo idiom rather than emit a wrong token.
    throw new Error(`nftQuoted: value needs escaping beyond the repo idiom: ${value}`);
  }
  return `"${value}"`;
}

/** The E3-provisioned table/chain skeleton (e3 raw/27), minus the rule. */
export const NAT_TABLE_RULESET = [
  `table ip ${NAT_TABLE} {`,
  `\tchain ${NAT_CHAIN} {`,
  `\t\ttype nat hook postrouting priority srcnat; policy accept;`,
  `\t}`,
  `}`,
  "",
].join("\n");

// ---------------------------------------------------------------------------
// Provisioner
// ---------------------------------------------------------------------------

export interface HostProvisionStatus {
  ok: boolean;
  ipForward: boolean;
  masquerade: boolean;
  detail: string;
}

export interface HostProvisionReport {
  converged: boolean;
  ipForward: "already-forwarding" | "enabled" | "failed";
  masquerade: "already-present" | "added" | "failed";
  detail: string;
}

export interface HostProvisionerOptions {
  /**
   * Persist ip_forward to /etc/sysctl.d (default true). Test seam; production
   * keeps persistence so a reboot does not silently un-provision the host.
   */
  persistSysctl?: boolean;
  warn?: (message: string) => void;
}

export class HostNetworkProvisioner {
  private readonly executor: GateExecutor;
  private readonly persistSysctl: boolean;
  private readonly warn: (message: string) => void;

  constructor(executor: GateExecutor, opts: HostProvisionerOptions = {}) {
    this.executor = executor;
    this.persistSysctl = opts.persistSysctl ?? true;
    this.warn = opts.warn ?? (() => {});
  }

  /** Read-only detection: is the host provisioned RIGHT NOW? */
  async verify(): Promise<HostProvisionStatus> {
    const fwd = await this.readIpForward();
    const masq = await this.readMasqueradeState();
    const problems: string[] = [];
    if (fwd !== "1") problems.push(`${SYSCTL_KEY}=${fwd === null ? "unreadable" : fwd}`);
    if (masq.present !== true) {
      problems.push(
        `${NAT_TABLE}/${NAT_CHAIN} MASQUERADE for ${JOB_PREFIX_CIDR} absent${masq.stderr ? ` (${masq.stderr})` : ""}`,
      );
    }
    return {
      ok: problems.length === 0,
      ipForward: fwd === "1",
      masquerade: masq.present === true,
      detail: problems.length === 0 ? "host provisioned" : `not provisioned: ${problems.join("; ")}`,
    };
  }

  /**
   * Idempotent convergence to the provisioned state (INT-U1/INT-X2): every
   * step is check-then-act-then-verify; a second run on a converged host
   * issues NO mutating command and adds NO duplicate rule. Any step that
   * cannot be completed AND verified returns a non-converged report — the
   * callers fail closed (main.ts fatal; the gate boundary refuses the
   * assignment). Never throws.
   */
  async ensureProvisioned(): Promise<HostProvisionReport> {
    const problems: string[] = [];

    // ---- 1. ip_forward: read → enable if needed → verify -----------------
    let ipForward: HostProvisionReport["ipForward"] = "failed";
    const fwdBefore = await this.readIpForward();
    if (fwdBefore === "1") {
      ipForward = "already-forwarding";
    } else if (fwdBefore === null) {
      problems.push(`${SYSCTL_KEY} unreadable via sysctl`);
    } else {
      const set = await this.exec(["sysctl", "-w", `${SYSCTL_KEY}=1`]);
      if (set.code !== 0) {
        problems.push(`sysctl -w ${SYSCTL_KEY}=1 failed: ${trim(set.stderr)}`);
      } else {
        if (this.persistSysctl) {
          // Best-effort persistence: a failed write is a WARN (reboot
          // drift is re-converged at the next agent start anyway); the
          // RUNTIME value is what gates admission and is verified below.
          const persist = await this.exec([
            "sh",
            "-c",
            `mkdir -p /etc/sysctl.d && printf '${SYSCTL_KEY}=1\\n' > '${SYSCTL_PERSIST_PATH}'`,
          ]);
          if (persist.code !== 0) {
            this.warn(`ip_forward persistence failed (${SYSCTL_PERSIST_PATH}): ${trim(persist.stderr)}`);
          }
        }
        const fwdAfter = await this.readIpForward();
        if (fwdAfter === "1") ipForward = "enabled";
        else problems.push(`${SYSCTL_KEY} still ${fwdAfter ?? "unreadable"} after sysctl -w`);
      }
    }

    // ---- 2. MASQUERADE: read → create/add only what is missing → verify ---
    let masquerade: HostProvisionReport["masquerade"] = "failed";
    const before = await this.readMasqueradeState();
    if (before.present === true) {
      masquerade = "already-present";
    } else if (before.present === null && !before.tableMissing) {
      // nft broken/unparseable — NOT actionable here, never counts as
      // provisioned (fail closed; the report carries the reason).
      problems.push(`nft -j list table ip ${NAT_TABLE} unreadable: ${before.stderr}`);
    } else {
      // Actionable absence: the whole table (first provisioning — the E3 bare
      // state, deterministic ENOENT, cf. e3 raw/27) or just the rule.
      if (before.tableMissing) {
        const create = await this.exec(["nft", "-f", "-"], { input: NAT_TABLE_RULESET });
        if (create.code !== 0) {
          problems.push(`nft create table ip ${NAT_TABLE} failed: ${trim(create.stderr)}`);
        }
      }
      if (problems.length === 0) {
        // VAL001-1 (FAIL record #45 comment 5931824979): nft's non-interactive
        // parser requires the comment value as a literally-quoted STRING token
        // — the argv element must CARRY the double-quote characters
        // (`"ecf:job-nat"`); unquoted, nftables 1.1.1 rejects the colon
        // (`syntax error, unexpected colon`, rc=1) and convergence can never
        // complete. Same bug class as the N002 E3-1 kill-switch quoting
        // (gate-runtime.ts/gate-watchdog.ts pass `comment "…"` the same way).
        // nft then stores exactly `ecf:job-nat`, which the readback detector
        // (masqueradeRulePresent) matches.
        const add = await this.exec([
          "nft", "add", "rule", "ip", NAT_TABLE, NAT_CHAIN,
          "ip", "saddr", JOB_PREFIX_CIDR, "oifname", "!=", "lo",
          "masquerade", "comment", nftQuoted(NAT_RULE_COMMENT),
        ]);
        if (add.code !== 0) {
          problems.push(`nft add masquerade rule failed: ${trim(add.stderr)}`);
        } else {
          const after = await this.readMasqueradeState();
          if (after.present === true) masquerade = "added";
          else problems.push(`masquerade rule not verified in live readback after add: ${after.stderr || "rule absent"}`);
        }
      }
    }

    const detail =
      problems.length === 0
        ? `host provisioned (ip_forward=${ipForward}, masquerade=${masquerade})`
        : problems.join("; ");
    return { converged: problems.length === 0, ipForward, masquerade, detail };
  }

  // ---- executor observations ------------------------------------------------

  /** "1" | "0" | null (unreadable — every caller treats null as NOT provisioned). */
  private async readIpForward(): Promise<"1" | "0" | null> {
    const r = await this.exec(["sysctl", "-n", SYSCTL_KEY]);
    if (r.code !== 0) return null;
    const v = trim(r.stdout);
    return v === "1" || v === "0" ? v : null;
  }

  /**
   * Structural read of the MASQUERADE state:
   * - present: our comment-labelled rule is live;
   * - absent: the table read fine and the rule is missing (actionable);
   * - tableMissing: the table itself does not exist (actionable — the E3 bare
   *   state; deterministic ENOENT stderr, cf. e3 raw/27);
   * - present null + !tableMissing: nft broken/unparseable (NOT actionable —
   *   fail closed with the reason).
   */
  private async readMasqueradeState(): Promise<{ present: boolean | null; stderr: string; tableMissing: boolean }> {
    const r = await this.exec(["nft", "-j", "list", "table", "ip", NAT_TABLE]);
    if (r.code !== 0) {
      const stderr = trim(r.stderr);
      return { present: null, stderr, tableMissing: /No such file/i.test(stderr) };
    }
    try {
      return { present: masqueradeRulePresent(JSON.parse(r.stdout)), stderr: "", tableMissing: false };
    } catch (err) {
      return {
        present: null,
        stderr: `unparseable nft -j output: ${err instanceof Error ? err.message : String(err)}`,
        tableMissing: false,
      };
    }
  }

  private exec(argv: readonly string[], opts: GateExecOptions = {}): Promise<GateExecResult> {
    return this.executor.exec(argv, opts);
  }
}

// ---------------------------------------------------------------------------
// Live-JSON verification (mirror of the @ecf/network readback helpers)
// ---------------------------------------------------------------------------

function trim(s: string): string {
  return s.trim();
}

interface RawRuleShape {
  family?: unknown;
  table?: unknown;
  chain?: unknown;
  comment?: unknown;
  expr?: unknown;
}

/**
 * Structural readback of OUR rule from live `nft -j list table ip ecf_nat`:
 * family=ip, table=ecf_nat, chain=postrouting, comment `ecf:job-nat`, a
 * masquerade statement and an `ip saddr 10.221.0.0/16` match. The `oifname !=
 * "lo"` guard is part of the rule text we install; readback identity is pinned
 * by the comment (only this module writes it) plus masquerade + prefix.
 */
export function masqueradeRulePresent(liveJson: unknown): boolean {
  const root = liveJson as { nftables?: Array<Record<string, unknown>> } | null;
  for (const item of root?.nftables ?? []) {
    const r = item.rule as RawRuleShape | undefined;
    if (!r) continue;
    if (r.family !== "ip" || r.table !== NAT_TABLE || r.chain !== NAT_CHAIN) continue;
    if (r.comment !== NAT_RULE_COMMENT) continue;
    const exprs = Array.isArray(r.expr) ? (r.expr as Array<Record<string, unknown>>) : [];
    let masq = false;
    let prefix = false;
    for (const e of exprs) {
      if ("masquerade" in e) masq = true;
      const m = e.match as
        | { left?: { payload?: { field?: string } }; right?: unknown }
        | undefined;
      if (!m?.left?.payload || m.left.payload.field !== "saddr") continue;
      const right = m.right as { prefix?: { addr?: unknown; len?: unknown } } | string | null;
      if (typeof right === "object" && right !== null && right.prefix !== undefined) {
        if (right.prefix?.addr === "10.221.0.0" && right.prefix?.len === 16) prefix = true;
      } else if (right === JOB_PREFIX_CIDR) {
        prefix = true;
      }
    }
    if (masq && prefix) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// The gate-acceptance boundary (INT-U2/INT-X1 detection seam)
// ---------------------------------------------------------------------------

/**
 * Gate boundary wrapper: BEFORE delegating to the production boundary, the
 * host must be (re-)converged to the provisioned state. A host that cannot be
 * provisioned refuses gate-dependent work with a clear, fail-closed error
 * BEFORE any gate resource exists (no netns, no veth, no process — the same
 * pre-resource direction as installPrecondition). Convergence is cheap and
 * idempotent on an already-provisioned host (two reads), so running it per
 * prepare is the honest detection point for drift (rule flushed, sysctl
 * reset) between agent start and job admission.
 */
export class ProvisionedGateBoundary implements JobGateBoundary {
  private readonly inner: JobGateBoundary;
  private readonly provisioner: HostNetworkProvisioner;

  constructor(inner: JobGateBoundary, provisioner: HostNetworkProvisioner) {
    this.inner = inner;
    this.provisioner = provisioner;
  }

  async prepare(input: { assignment: JobAssignment }): Promise<GatePreparation> {
    const report = await this.provisioner.ensureProvisioned();
    if (!report.converged) {
      // Fail closed BEFORE the inner boundary is touched — the refusal is
      // the assignment's Failed status (§11: agent-side errors never crash
      // the loop), and the message names the missing host state.
      throw new EcfError(
        "validation",
        `host network provisioning unavailable — refusing gate-dependent work (fail-closed, INT001 E3-2): ${report.detail}`,
      );
    }
    return this.inner.prepare(input);
  }
}
