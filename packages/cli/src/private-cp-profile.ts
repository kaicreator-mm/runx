/**
 * D01 (#276): private control-plane deployment profile qualification.
 *
 * Leaf-only PURE validator: no IO, no network, no process probes, no secrets.
 * Input is an operator-authored deployment profile DECLARATION (typed facts —
 * booleans/enums/identifiers, never credential VALUES); output is a typed
 * verdict:
 *
 *   QUALIFIED     — declared topology proves the CP is private: a measured or
 *                   operator-declared private/loopback bind, explicit ingress
 *                   facts (firewall / container published-port / known
 *                   authenticating edge proxy) whenever the bind can be
 *                   reached beyond loopback, an explicitly configured admin
 *                   token, declared trusted Admin/worker callers, and exactly
 *                   one active CP/verifier process with the in-process nonce
 *                   store. The trusted-caller facts are carried on the verdict
 *                   as the POSITIVE ORACLE the later real-host check (Q01)
 *                   must reproduce; a local declaration is never real-host
 *                   proof.
 *   NOT_QUALIFIED — facts missing or unsupported (no firewall/container-port
 *                   fact, CLI-default listen provenance, admin token absent,
 *                   hostname bind, unsupported nonce-store declaration…).
 *   BLOCKED       — actively unsafe or contradictory declarations: public
 *                   exposure, wildcard bind claimed loopback-only, unknown
 *                   upstream proxy or service token, multiple active
 *                   CP/verifier processes with the per-process nonce store,
 *                   or a malformed profile. Never waived.
 *
 * Anti-assumptions encoded (fail closed):
 * - External anonymous direct CP GET/POST is NEVER assumed denied merely
 *   because the CP's `adminToken` is optional-and-present or because the CLI
 *   config defaults `listen.host` to 127.0.0.1: the bind must be a measured /
 *   operator-declared fact, and reachability beyond loopback requires an
 *   explicit external-deny ingress fact. The CP's in-server bearer check is a
 *   weak guard on legacy routes and is never treated as an ingress control.
 * - The declared exposure and the measured bind must agree: a NONPRIVATE bind
 *   (public literal — including the IPv4-mapped IPv6 spelling of one) declared
 *   as private-network exposure is a contradiction and BLOCKS, and EVERY
 *   non-loopback bind (private, wildcard, public, hostname) requires an
 *   external-deny ingress fact to qualify.
 * - Hostnames are never assumed private: an unclassifiable hostname is
 *   disqualified both as a listen bind and as a container published-port
 *   hostIp (only loopback/private IP literals can demonstrate denial).
 * - The single-use nonce anti-replay store of this CP build is IN-PROCESS
 *   (packages/control-plane/src/server.ts composes the application gateway,
 *   whose consume-nonce closure keeps a per-process Map): more than one
 *   active CP/verifier process silently defeats single-use enforcement, so
 *   the profile must declare exactly one of each, and a "shared-durable"
 *   nonce-store declaration is unsupported by this build (NOT_QUALIFIED).
 *
 * Probe discipline: this module fires nothing anywhere — evaluation is a pure
 * function of the declaration, so every check here is passive by construction.
 * Diagnostics and summaries contain only fixed guidance text and finding
 * codes; operator free-text fields (scope/id identifiers) are deliberately
 * never echoed so that pasted secret material cannot leak into probe output.
 */
import { z } from "zod";
import type { CliConfig } from "./config.ts";

// ---------------------------------------------------------------------------
// Declared facts (no secret values, ever)
// ---------------------------------------------------------------------------

/**
 * Where the listen fact came from. "measured" (observed on the host, e.g. via
 * ss/netstat) or "operator-declared" (explicit config the operator owns) are
 * accepted bind evidence. "cli-config-default" — the value derived from the
 * CLI config's built-in default — is NOT evidence: ECF_LISTEN_HOST or a config
 * file may bind the real deployment elsewhere.
 */
export const ListenProvenanceSchema = z.enum([
  "measured",
  "operator-declared",
  "cli-config-default",
]);
export type ListenProvenance = z.infer<typeof ListenProvenanceSchema>;

export const ListenFactSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(0).max(65535),
  provenance: ListenProvenanceSchema,
});
export type ListenFact = z.infer<typeof ListenFactSchema>;

/**
 * Declared reachability of the CP port. "public-internet" is always BLOCKED
 * for this private service plane (L2 §4): real public reachability could only
 * be measured by the later real-host check (Q01) on a supported host, never
 * declared into existence here.
 */
export const ExposureSchema = z.enum(["loopback-only", "private-network", "public-internet"]);
export type Exposure = z.infer<typeof ExposureSchema>;

/** Host firewall / cloud security-group fact for the CP port. */
export const FirewallFactSchema = z.object({
  kind: z.literal("firewall"),
  /** Non-secret identifier (e.g. "sg-private-cp"); NEVER echoed into diagnostics. */
  scope: z.string().min(1),
  /** Must be true for the fact to demonstrate external inbound denial. */
  deniesExternalInbound: z.boolean(),
  /** The CP port(s) the rule covers; the listen port must be among them. */
  coveredPorts: z.array(z.number().int().min(0).max(65535)).min(1),
});
export type FirewallFact = z.infer<typeof FirewallFactSchema>;

/**
 * Container published-port fact (docker -p style): the HOST ip/port the CP
 * port is published on. A loopback or private hostIp is an external-deny
 * fact; a public hostIp is an open publication and disqualifies; a hostname
 * hostIp is unclassifiable (never assumed private) and disqualifies.
 */
export const ContainerPortFactSchema = z.object({
  kind: z.literal("container-published-port"),
  hostIp: z.string().min(1),
  hostPort: z.number().int().min(0).max(65535),
});
export type ContainerPortFact = z.infer<typeof ContainerPortFactSchema>;

/**
 * Upstream (reverse) proxy fact. Only a KNOWN and AUTHENTICATING proxy can
 * stand in as the external-deny fact (edge rejects anonymous requests). An
 * UNKNOWN proxy is BLOCKED: its deny posture cannot be verified. A known but
 * non-authenticating proxy neither helps nor harms — it simply cannot count
 * as the deny fact.
 */
export const UpstreamProxyFactSchema = z.object({
  kind: z.literal("upstream-proxy"),
  /** Non-secret identifier; NEVER echoed into diagnostics. */
  id: z.string().min(1),
  known: z.boolean(),
  authenticating: z.boolean(),
});
export type UpstreamProxyFact = z.infer<typeof UpstreamProxyFactSchema>;

export const IngressFactSchema = z.discriminatedUnion("kind", [
  FirewallFactSchema,
  ContainerPortFactSchema,
  UpstreamProxyFactSchema,
]);
export type IngressFact = z.infer<typeof IngressFactSchema>;

/**
 * Admin-token POSTURE declaration. Deliberately value-free: `present` plus
 * where it is configured, never the token. Presence alone is necessary, not
 * sufficient — it never substitutes for an ingress fact.
 */
export const AdminTokenFactSchema = z.object({
  present: z.boolean(),
  /** Required when present: which trusted channel carries it. */
  source: z.enum(["config", "env"]).optional(),
});
export type AdminTokenFact = z.infer<typeof AdminTokenFactSchema>;

export const ServiceTokenFactSchema = z.object({
  /** Non-secret identifier; NEVER echoed into diagnostics. */
  id: z.string().min(1),
  known: z.boolean(),
});
export type ServiceTokenFact = z.infer<typeof ServiceTokenFactSchema>;

/**
 * Trusted-caller declaration: the access policy's positive intent. This is
 * the oracle the later real-host check (Q01) must reproduce (Admin via the
 * configured bearer token, workers via signed agent tokens, services via the
 * assertion channel).
 */
export const TrustedCallerFactSchema = z.object({
  role: z.enum(["admin", "worker", "service"]),
  authenticatedVia: z.enum(["bearer-admin-token", "signed-agent-token", "assertion-channel"]),
});
export type TrustedCallerFact = z.infer<typeof TrustedCallerFactSchema>;

/**
 * Active-process declaration. This CP build's single-use nonce anti-replay
 * store is in-process, so exactly one active CP process and one verifier
 * process is mandatory; "shared-durable" is not provided by this build.
 */
export const ProcessTopologySchema = z.object({
  controlPlaneInstances: z.number().int().min(1),
  verifierInstances: z.number().int().min(1),
  nonceStore: z.enum(["in-memory", "shared-durable"]),
});
export type ProcessTopology = z.infer<typeof ProcessTopologySchema>;

export const AccessPolicySchema = z.object({
  adminToken: AdminTokenFactSchema,
  serviceTokens: z.array(ServiceTokenFactSchema).default([]),
  trustedCallers: z.array(TrustedCallerFactSchema).default([]),
});
export type AccessPolicy = z.infer<typeof AccessPolicySchema>;

export const CpDeploymentProfileSchema = z.object({
  deployment: z.string().min(1),
  listen: ListenFactSchema,
  exposure: ExposureSchema,
  ingress: z.array(IngressFactSchema).default([]),
  accessPolicy: AccessPolicySchema,
  processes: ProcessTopologySchema,
});
export type CpDeploymentProfile = z.infer<typeof CpDeploymentProfileSchema>;

// ---------------------------------------------------------------------------
// Verdict model
// ---------------------------------------------------------------------------

export type FindingSeverity = "blocker" | "disqualifier" | "info";

export interface Finding {
  /** Stable machine-readable code; the only finding content echoed anywhere. */
  code: string;
  severity: FindingSeverity;
  /** Fixed guidance text owned by this module; never embeds operator input. */
  message: string;
}

export type CpIngressVerdictStatus = "QUALIFIED" | "NOT_QUALIFIED" | "BLOCKED";

export interface CpIngressVerdict {
  status: CpIngressVerdictStatus;
  findings: Finding[];
  /**
   * Present only on QUALIFIED: the declared trusted-caller positive oracle
   * that the later real-host check (Q01) must reproduce on the actual host.
   */
  oracle?: { trustedCallers: readonly TrustedCallerFact[] };
}

function blocker(code: string, message: string): Finding {
  return { code, severity: "blocker", message };
}
function disqualifier(code: string, message: string): Finding {
  return { code, severity: "disqualifier", message };
}
function info(code: string, message: string): Finding {
  return { code, severity: "info", message };
}

/**
 * Fixed guidance text for a finding code. Fail-safe: an unregistered code can
 * never yield an undefined message.
 */
function msg(code: string): string {
  return MESSAGES[code] ?? `deployment profile finding ${code} (no guidance text registered)`;
}

// ---------------------------------------------------------------------------
// Bind address classification
// ---------------------------------------------------------------------------

export type ListenHostClass = "loopback" | "wildcard" | "private" | "hostname" | "public";

/**
 * Classify a bind address from its declaration alone (no DNS resolution —
 * a hostname stays "hostname" and is unclassifiable without a measurement).
 *
 * IPv4-mapped IPv6 literals (`::ffff:a.b.c.d`) are normalized to their
 * embedded IPv4 before classification: the mapped spelling is the SAME
 * address, so `::ffff:10.0.0.1` is private and `::ffff:203.0.113.10` is
 * public. A malformed mapped tail (octet > 255) is not an address this
 * module can prove anything about and falls through to "public" (fail
 * closed).
 */
export function classifyListenHost(host: string): ListenHostClass {
  const h = host.trim().toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  const mappedIPv4 = mapped?.[1];
  if (mappedIPv4 !== undefined && mappedIPv4.split(".").every((octet) => Number(octet) <= 255)) {
    return classifyListenHost(mappedIPv4);
  }
  if (h === "localhost" || h === "::1" || h.startsWith("127.")) {
    return "loopback";
  }
  if (h === "0.0.0.0" || h === "::" || h === "*") {
    return "wildcard";
  }
  if (/^10(\.\d{1,3}){3}$/.test(h)) return "private";
  if (/^192\.168(\.\d{1,3}){2}$/.test(h)) return "private";
  if (/^172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}$/.test(h)) return "private";
  if (/^169\.254(\.\d{1,3}){2}$/.test(h)) return "private";
  if (h.startsWith("fe80:")) return "private";
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return "private"; // fc00::/7 unique-local
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return "public";
  if (h.includes(":")) return "public"; // other IPv6 literals: not provably private
  return "hostname";
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/** Finding codes emitted by evaluateCpIngressProfile. */
export const CpIngressFindingCodes = {
  PROFILE_MALFORMED: "PROFILE_MALFORMED",
  EXPOSURE_PUBLIC: "EXPOSURE_PUBLIC",
  EXPOSURE_CONTRADICTION: "EXPOSURE_CONTRADICTION",
  LISTEN_PROVENANCE_UNMEASURED: "LISTEN_PROVENANCE_UNMEASURED",
  HOSTNAME_BIND_UNCLASSIFIABLE: "HOSTNAME_BIND_UNCLASSIFIABLE",
  INGRESS_FACTS_MISSING: "INGRESS_FACTS_MISSING",
  INGRESS_DENY_DECLARED_FALSE: "INGRESS_DENY_DECLARED_FALSE",
  FIREWALL_PORT_MISMATCH: "FIREWALL_PORT_MISMATCH",
  CONTAINER_PORT_PUBLIC: "CONTAINER_PORT_PUBLIC",
  CONTAINER_PORT_HOST_UNCLASSIFIABLE: "CONTAINER_PORT_HOST_UNCLASSIFIABLE",
  UNKNOWN_UPSTREAM_PROXY: "UNKNOWN_UPSTREAM_PROXY",
  UNKNOWN_SERVICE_TOKEN: "UNKNOWN_SERVICE_TOKEN",
  ADMIN_TOKEN_ABSENT: "ADMIN_TOKEN_ABSENT",
  ADMIN_TOKEN_SOURCE_UNDECLARED: "ADMIN_TOKEN_SOURCE_UNDECLARED",
  SINGLE_INSTANCE_REQUIRED: "SINGLE_INSTANCE_REQUIRED",
  NONCE_SCOPE_UNSUPPORTED: "NONCE_SCOPE_UNSUPPORTED",
  TRUSTED_CALLERS_UNDECLARED: "TRUSTED_CALLERS_UNDECLARED",
} as const;

const MESSAGES: Record<string, string> = {
  [CpIngressFindingCodes.PROFILE_MALFORMED]:
    "the deployment profile declaration is malformed (wrong types, missing required facts, or not an object); " +
    "declare the full typed profile: deployment id, measured/declared listen fact, exposure, ingress facts, " +
    "access policy and process topology.",
  [CpIngressFindingCodes.EXPOSURE_PUBLIC]:
    "declared exposure is public-internet: this is a PRIVATE service plane and a publicly reachable control " +
    "plane is an unsafe profile that is never waived; re-deploy the CP on a private/loopback bind with " +
    "explicitly denied external inbound. Real public reachability could only be measured by the later " +
    "real-host check (Q01) on a supported host, never declared.",
  [CpIngressFindingCodes.EXPOSURE_CONTRADICTION]:
    "the declared exposure contradicts the declared bind (a loopback-only claim requires a loopback bind, and " +
    "a private-network claim requires a private or wildcard bind — a public bind contradicts it and is never " +
    "a private network): fix the exposure declaration or the listen fact so they describe the same deployment.",
  [CpIngressFindingCodes.LISTEN_PROVENANCE_UNMEASURED]:
    "the listen fact is derived from the CLI config default (127.0.0.1): a default is NOT evidence of the " +
    "deployment bind — ECF_LISTEN_HOST or a config file may bind the real deployment elsewhere. Declare the " +
    "bind as measured on the host (e.g. ss/netstat) or as an explicit operator-owned declaration.",
  [CpIngressFindingCodes.HOSTNAME_BIND_UNCLASSIFIABLE]:
    "the bind is a hostname, which cannot be classified from a declaration alone (no resolution is performed " +
    "by this passive validator): declare the bind as a concrete IP measured on the host.",
  [CpIngressFindingCodes.INGRESS_FACTS_MISSING]:
    "no ingress fact demonstrates that external anonymous direct CP GET/POST is denied: an optional adminToken " +
    "or a default loopback assumption never proves denial. Provide a firewall/security-group fact with " +
    "deniesExternalInbound=true covering the CP port, a container published-port fact bound to a loopback or " +
    "private host IP, or a known authenticating upstream-proxy fact.",
  [CpIngressFindingCodes.INGRESS_DENY_DECLARED_FALSE]:
    "a declared firewall fact explicitly does NOT deny external inbound (an open-ingress declaration): either " +
    "fix the rule to deny external inbound on the CP port or remove the fact and provide a real deny fact.",
  [CpIngressFindingCodes.FIREWALL_PORT_MISMATCH]:
    "a declared firewall fact does not cover the CP listen port, so it demonstrates nothing about the CP " +
    "port's external reachability: extend the rule's covered ports to include the CP port or add a covering fact.",
  [CpIngressFindingCodes.CONTAINER_PORT_PUBLIC]:
    "a container published-port fact publishes the CP port on a public host IP: re-publish the port bound to " +
    "a loopback or private host IP only.",
  [CpIngressFindingCodes.CONTAINER_PORT_HOST_UNCLASSIFIABLE]:
    "a container published-port fact names its host IP as a hostname, which this passive validator can neither " +
    "resolve nor classify (a hostname may resolve anywhere and is never assumed private): re-publish the port " +
    "bound to a concrete loopback or private host IP measured on the host.",
  [CpIngressFindingCodes.UNKNOWN_UPSTREAM_PROXY]:
    "an unknown upstream proxy sits in front of the CP and its deny/auth posture cannot be verified: remove " +
    "the proxy or replace it with a known, authenticating edge proxy before qualifying this deployment.",
  [CpIngressFindingCodes.UNKNOWN_SERVICE_TOKEN]:
    "an unknown service token is declared in the access policy: unidentified credentials in the trust path are " +
    "unverifiable — remove the token or record its known identity/rotation owner.",
  [CpIngressFindingCodes.ADMIN_TOKEN_ABSENT]:
    "no admin token is declared configured: the CP's adminToken is OPTIONAL in server config and admin routes " +
    "are unauthenticated for anything that can reach the bind address. Configure adminToken (config or env) " +
    "and declare it present with its source.",
  [CpIngressFindingCodes.ADMIN_TOKEN_SOURCE_UNDECLARED]:
    "an admin token is declared present but without its trusted channel (config or env): declare the source so " +
    "the credential's provenance is auditable.",
  [CpIngressFindingCodes.SINGLE_INSTANCE_REQUIRED]:
    "more than one active CP/verifier process is declared: this build's single-use nonce anti-replay store is " +
    "IN-PROCESS, so extra active processes silently defeat replay protection. Run exactly one active CP " +
    "process and one verifier process (a shared durable nonce store would require a code change, not a declaration).",
  [CpIngressFindingCodes.NONCE_SCOPE_UNSUPPORTED]:
    "a shared-durable nonce store is declared, but this CP build's nonce anti-replay store is in-process " +
    "(per-process Map in the application gateway): the declaration is unsupported by this build. Declare " +
    "'in-memory' with exactly one active CP/verifier process.",
  [CpIngressFindingCodes.TRUSTED_CALLERS_UNDECLARED]:
    "no trusted callers are declared: declare the Admin/worker/service callers the access policy intends to " +
    "allow (bearer admin token, signed agent tokens, assertion channel) — this is the positive oracle the " +
    "later real-host check (Q01) must reproduce.",
};

/**
 * Evaluate a deployment profile declaration. NEVER throws and NEVER performs
 * IO: malformed input yields a BLOCKED verdict with a PROFILE_MALFORMED
 * finding (paths only — received values are never echoed).
 */
export function evaluateCpIngressProfile(input: unknown): CpIngressVerdict {
  const parsed = CpDeploymentProfileSchema.safeParse(input);
  if (!parsed.success) {
    const paths = parsed.error.issues
      .map((issue) => issue.path.join("."))
      .filter((p) => p.length > 0)
      .sort();
    const detail = paths.length > 0 ? ` (invalid or missing facts at: ${[...new Set(paths)].join(", ")})` : "";
    return {
      status: "BLOCKED",
      findings: [blocker(CpIngressFindingCodes.PROFILE_MALFORMED, msg(CpIngressFindingCodes.PROFILE_MALFORMED) + detail)],
    };
  }

  const profile = parsed.data;
  const findings: Finding[] = [];

  // 1. Public exposure: always blocked for the private service plane.
  if (profile.exposure === "public-internet") {
    findings.push(blocker(CpIngressFindingCodes.EXPOSURE_PUBLIC, msg(CpIngressFindingCodes.EXPOSURE_PUBLIC)));
  }

  const bindClass = classifyListenHost(profile.listen.host);

  // 2. Exposure/bind consistency (contradictions are blocked, not softened).
  //    A hostname bind is UNCLASSIFIABLE, not known-non-loopback: with it, a
  //    loopback-only claim is unproven (disqualified below), not contradicted.
  //    A PUBLIC bind under a private-network claim is a direct contradiction:
  //    a public bind is never a private network (fail closed — review #294 P1).
  if (profile.exposure === "loopback-only" && (bindClass === "private" || bindClass === "public" || bindClass === "wildcard")) {
    findings.push(
      blocker(CpIngressFindingCodes.EXPOSURE_CONTRADICTION, msg(CpIngressFindingCodes.EXPOSURE_CONTRADICTION)),
    );
  } else if (profile.exposure === "private-network" && bindClass === "public") {
    findings.push(
      blocker(CpIngressFindingCodes.EXPOSURE_CONTRADICTION, msg(CpIngressFindingCodes.EXPOSURE_CONTRADICTION)),
    );
  } else if (bindClass === "loopback" && profile.exposure === "private-network") {
    findings.push(
      info(
        "EXPOSURE_OVERCLAIMED",
        "a loopback bind is declared with private-network exposure: the exposure claim is broader than the " +
          "bind proves; exposure should be loopback-only unless another listener fact exists.",
      ),
    );
  }

  // 3. Bind evidence quality.
  if (profile.listen.provenance === "cli-config-default") {
    findings.push(
      disqualifier(
        CpIngressFindingCodes.LISTEN_PROVENANCE_UNMEASURED,
        msg(CpIngressFindingCodes.LISTEN_PROVENANCE_UNMEASURED),
      ),
    );
  }
  if (bindClass === "hostname") {
    findings.push(
      disqualifier(
        CpIngressFindingCodes.HOSTNAME_BIND_UNCLASSIFIABLE,
        msg(CpIngressFindingCodes.HOSTNAME_BIND_UNCLASSIFIABLE),
      ),
    );
  }

  // 4. External-deny ingress facts: mandatory for EVERY non-loopback bind —
  //    private, wildcard, public or hostname (a public bind additionally
  //    contradicts a private exposure claim above; a hostname bind is already
  //    disqualified as unclassifiable). This is the exact anti-assumption: no
  //    ingress fact, no inferred denial — regardless of the optional
  //    adminToken (review #294 P1: public binds previously skipped this).
  const needsIngressFact = bindClass !== "loopback";
  if (needsIngressFact) {
    let satisfied = false;
    for (const fact of profile.ingress) {
      if (fact.kind === "firewall") {
        if (!fact.deniesExternalInbound) {
          findings.push(
            disqualifier(
              CpIngressFindingCodes.INGRESS_DENY_DECLARED_FALSE,
              msg(CpIngressFindingCodes.INGRESS_DENY_DECLARED_FALSE),
            ),
          );
          continue;
        }
        if (!fact.coveredPorts.includes(profile.listen.port)) {
          findings.push(
            disqualifier(
              CpIngressFindingCodes.FIREWALL_PORT_MISMATCH,
              msg(CpIngressFindingCodes.FIREWALL_PORT_MISMATCH),
            ),
          );
          continue;
        }
        satisfied = true;
      } else if (fact.kind === "container-published-port") {
        const hostIpClass = classifyListenHost(fact.hostIp);
        if (hostIpClass === "public" || hostIpClass === "wildcard") {
          findings.push(
            disqualifier(
              CpIngressFindingCodes.CONTAINER_PORT_PUBLIC,
              msg(CpIngressFindingCodes.CONTAINER_PORT_PUBLIC),
            ),
          );
          continue;
        }
        if (hostIpClass === "hostname") {
          // A hostname is never assumed private (review #294 P2-1): it could
          // resolve anywhere, so it cannot demonstrate external denial.
          findings.push(
            disqualifier(
              CpIngressFindingCodes.CONTAINER_PORT_HOST_UNCLASSIFIABLE,
              msg(CpIngressFindingCodes.CONTAINER_PORT_HOST_UNCLASSIFIABLE),
            ),
          );
          continue;
        }
        if (fact.hostPort === profile.listen.port) satisfied = true;
      } else {
        // upstream-proxy: unknown is blocked below; known+authenticating is a
        // valid external-deny fact (edge rejects anonymous requests).
        if (!fact.known) {
          findings.push(
            blocker(CpIngressFindingCodes.UNKNOWN_UPSTREAM_PROXY, msg(CpIngressFindingCodes.UNKNOWN_UPSTREAM_PROXY)),
          );
        } else if (fact.authenticating) {
          satisfied = true;
        } else {
          findings.push(
            info(
              "PROXY_PASSTHROUGH_NON_AUTHENTICATING",
              "a known upstream proxy that does not authenticate is in the path: it neither strengthens nor " +
                "weakens the profile, but it cannot count as the external-deny fact on its own.",
            ),
          );
        }
      }
    }
    if (!satisfied) {
      findings.push(
        disqualifier(CpIngressFindingCodes.INGRESS_FACTS_MISSING, msg(CpIngressFindingCodes.INGRESS_FACTS_MISSING)),
      );
    }
  }

  // 5. Unknown upstream proxies are blocked even when another fact satisfied
  //    the ingress requirement above (checked again here for non-private
  //    binds, where the loop above never ran).
  for (const fact of profile.ingress) {
    if (fact.kind === "upstream-proxy" && !fact.known) {
      const alreadyBlocked = findings.some((f) => f.code === CpIngressFindingCodes.UNKNOWN_UPSTREAM_PROXY);
      if (!alreadyBlocked) {
        findings.push(
          blocker(CpIngressFindingCodes.UNKNOWN_UPSTREAM_PROXY, msg(CpIngressFindingCodes.UNKNOWN_UPSTREAM_PROXY)),
        );
      }
    }
  }

  // 6. Service tokens must be known.
  for (const token of profile.accessPolicy.serviceTokens) {
    if (!token.known) {
      findings.push(
        blocker(CpIngressFindingCodes.UNKNOWN_SERVICE_TOKEN, msg(CpIngressFindingCodes.UNKNOWN_SERVICE_TOKEN)),
      );
    }
  }

  // 7. Admin token posture (necessary, never sufficient).
  if (!profile.accessPolicy.adminToken.present) {
    findings.push(
      disqualifier(CpIngressFindingCodes.ADMIN_TOKEN_ABSENT, msg(CpIngressFindingCodes.ADMIN_TOKEN_ABSENT)),
    );
  } else if (profile.accessPolicy.adminToken.source === undefined) {
    findings.push(
      disqualifier(
        CpIngressFindingCodes.ADMIN_TOKEN_SOURCE_UNDECLARED,
        msg(CpIngressFindingCodes.ADMIN_TOKEN_SOURCE_UNDECLARED),
      ),
    );
  }

  // 8. Single active process for the in-process nonce store.
  const { controlPlaneInstances, verifierInstances, nonceStore } = profile.processes;
  if (nonceStore === "shared-durable") {
    findings.push(
      disqualifier(
        CpIngressFindingCodes.NONCE_SCOPE_UNSUPPORTED,
        msg(CpIngressFindingCodes.NONCE_SCOPE_UNSUPPORTED),
      ),
    );
  }
  if (controlPlaneInstances !== 1 || verifierInstances !== 1) {
    findings.push(
      blocker(CpIngressFindingCodes.SINGLE_INSTANCE_REQUIRED, msg(CpIngressFindingCodes.SINGLE_INSTANCE_REQUIRED)),
    );
  }

  // 9. Trusted callers: the positive oracle Q01 must reproduce.
  if (profile.accessPolicy.trustedCallers.length === 0) {
    findings.push(
      disqualifier(
        CpIngressFindingCodes.TRUSTED_CALLERS_UNDECLARED,
        msg(CpIngressFindingCodes.TRUSTED_CALLERS_UNDECLARED),
      ),
    );
  }

  const hasBlocker = findings.some((f) => f.severity === "blocker");
  const hasDisqualifier = findings.some((f) => f.severity === "disqualifier");
  const status: CpIngressVerdictStatus = hasBlocker ? "BLOCKED" : hasDisqualifier ? "NOT_QUALIFIED" : "QUALIFIED";

  return status === "QUALIFIED"
    ? { status, findings, oracle: { trustedCallers: profile.accessPolicy.trustedCallers } }
    : { status, findings };
}

// ---------------------------------------------------------------------------
// Sanitized summary (probe-output safety)
// ---------------------------------------------------------------------------

/**
 * Deterministic, sanitized multi-line summary of a verdict. Contains only the
 * status, severity counts, finding codes and this module's fixed guidance
 * text — operator free-text fields (scope/id identifiers) are never echoed,
 * so pasted secret material cannot leak into probe or log output.
 */
export function summarizeVerdict(verdict: CpIngressVerdict): string {
  const count = (severity: FindingSeverity) => verdict.findings.filter((f) => f.severity === severity).length;
  const lines: string[] = [
    `cp-ingress profile verdict: ${verdict.status}`,
    `findings: ${verdict.findings.length} (blockers=${count("blocker")}, disqualifiers=${count("disqualifier")}, info=${count("info")})`,
  ];
  for (const finding of verdict.findings) {
    lines.push(`- [${finding.severity}] ${finding.code}: ${finding.message}`);
  }
  if (verdict.oracle) {
    lines.push(`positive oracle (for Q01 real-host reproduction): ${verdict.oracle.trustedCallers.map((c) => `${c.role}/${c.authenticatedVia}`).join(", ")}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Read-only derivation from the parsed CLI config (T01)
// ---------------------------------------------------------------------------

export interface ProfileFromCliConfigOptions {
  /** Declared reachability of the CP port (required operator fact). */
  exposure: Exposure;
  /** Active-process declaration (required operator fact). */
  processes: ProcessTopology;
  /** Ingress facts (firewall / container port / upstream proxy). */
  ingress?: IngressFact[];
  /** Access-policy facts; adminToken defaults derived from the CLI config. */
  accessPolicy?: {
    adminToken?: AdminTokenFact;
    serviceTokens?: ServiceTokenFact[];
    trustedCallers?: TrustedCallerFact[];
  };
  /**
   * Listen provenance. Defaults to "cli-config-default" — the honest default,
   * because the helper cannot know whether the host/port were explicitly
   * configured or merely fell back to the built-in 127.0.0.1:8787 default.
   * A default never qualifies (see LISTEN_PROVENANCE_UNMEASURED).
   */
  listenProvenance?: ListenProvenance;
}

/**
 * Build a deployment profile skeleton from an already-parsed CLI config
 * (read-only import; config.ts is T01-owned and never modified here). The
 * listen fact is copied from config.listen but marked provenance
 * "cli-config-default" unless the caller overrides it — the CLI default
 * loopback bind is not evidence of the deployment bind.
 */
export function profileFromCliConfig(
  config: CliConfig,
  opts: ProfileFromCliConfigOptions,
): CpDeploymentProfile {
  const token = config.adminToken;
  const adminToken: AdminTokenFact =
    opts.accessPolicy?.adminToken ??
    (token !== null && token !== undefined && token.length > 0
      ? { present: true, source: "config" }
      : { present: false });
  return {
    deployment: config.deployment,
    listen: {
      host: config.listen.host,
      port: config.listen.port,
      provenance: opts.listenProvenance ?? "cli-config-default",
    },
    exposure: opts.exposure,
    ingress: opts.ingress ?? [],
    accessPolicy: {
      adminToken,
      serviceTokens: opts.accessPolicy?.serviceTokens ?? [],
      trustedCallers: opts.accessPolicy?.trustedCallers ?? [],
    },
    processes: opts.processes,
  };
}
