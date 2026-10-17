/**
 * CJ6 F01: explicit, local operator-only CLI publication enrollment.
 *
 * An operator manually supplies --operator-exposure-profile to ecf serve.
 * The file is an OS-protected approval artefact, not user JSON config, MCP,
 * HTTP, or a second scheduler. Ordinary serve leaves this entire path OFF.
 * External HTTPS/DNS/TLS remains provisioned by the operator.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import { EcfError } from "@ecf/contracts";
import type { ControlPlaneDeps } from "@ecf/control-plane";
import { createV06VerifiedOperatorIngress } from "../../control-plane/src/v06-verified-operator-ingress.ts";
import { createV06OperatorObservedIngressProvider } from "../../network/src/v06-operator-observed-provider.ts";
import type { CliConfig } from "./config.ts";
import type { V06OperatorBootstrap } from "./v06-operator-loopback-env.ts";

const Ref = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const ApprovedRef = z.string().regex(/^cell-private:[A-Za-z0-9._-]{1,96}$/);
const ApprovalSchema = z.object({
  exposure_id: Ref,
  service_id: Ref,
  effective_tenant: Ref,
  deployment_id: Ref,
  visibility: z.literal("public"),
  protocol: z.literal("https"),
  public_visibility_approved: z.literal(true),
  policy_revision: Ref,
  approved_cell_ingress_identity: Ref,
  private_target_ref: ApprovedRef,
  route_generation: z.number().int().positive(),
  expires_at: z.string().datetime({ offset: true }),
  receipt_nonce: Ref,
}).strict();
const ProfileSchema = z.object({
  approval: ApprovalSchema,
  /** The operator guarantees this public TLS edge fronts the approved Guard. */
  publicOrigin: z.url(),
  /** Explicit operator reservation of the external TLS ingress until this time. */
  approvedEdgeLeaseUntil: z.string().datetime({ offset: true }),
  /** The operator must confirm public access for THIS route revision. */
  explicitPublicConfirmation: z.literal(true),
}).strict();

function protectedOperatorProfile(file: string): unknown {
  if (!isAbsolute(file) || file.includes("\0") ||
      typeof process.getuid !== "function") {
    throw new EcfError("validation", "Operator profile requires an absolute Linux file");
  }
  let fd: number | null = null;
  try {
    const parent = statSync(dirname(file));
    if (!parent.isDirectory() || parent.uid !== process.getuid() ||
        (parent.mode & 0o022) !== 0) {
      throw new Error("operator approval directory is not protected");
    }
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 8192 ||
        stat.size === 0 || stat.uid !== process.getuid() ||
        (stat.mode & 0o077) !== 0) {
      throw new Error("unprotected Operator approval file");
    }
    return JSON.parse(readFileSync(fd, { encoding: "utf8" }));
  } catch {
    throw new EcfError("validation",
      "Operator exposure profile absent, malformed, or OS permissions not protected");
  } finally {
    if (fd != null) closeSync(fd);
  }
}

export function resolveV06OperatorExposureProfile(input: {
  file: string | undefined;
  config: CliConfig;
  bootstrap: V06OperatorBootstrap | null;
  /** Resolved trusted effective tenant/deployment; no default/test shortcut. */
  pinned: { effective_tenant: string; deployment_id: string } | null;
  now?: () => string;
}): NonNullable<ControlPlaneDeps["v06OperatorExposure"]> | null {
  if (input.file == null) return null;
  const approved = ProfileSchema.safeParse(protectedOperatorProfile(input.file));
  if (!approved.success) {
    throw new EcfError("validation", "invalid explicit operator Exposure approval");
  }
  const profile = approved.data;
  const approval = profile.approval;
  if (input.bootstrap == null || input.pinned == null ||
      input.config.v06.ingress.enabled !== true ||
      input.config.v06.ingress.provider !== "operator_proxy" ||
      !input.config.v06.ingress.publicExposureEnabled ||
      approval.effective_tenant !== input.pinned.effective_tenant ||
      approval.deployment_id !== input.pinned.deployment_id ||
      approval.private_target_ref !== input.bootstrap.approvedPrivateTargetRef ||
      approval.approved_cell_ingress_identity !==
        input.config.v06.ingress.approvedCellIngressIdentityRef) {
    throw new EcfError("validation", "operator public Exposure is not allowed by pinned CP deployment");
  }
  let origin: URL;
  try { origin = new URL(profile.publicOrigin); }
  catch { throw new EcfError("validation", "invalid trusted HTTPS Gateway origin"); }
  if (origin.protocol !== "https:" || origin.port !== "" ||
      origin.pathname !== "/" || origin.search !== "" || origin.hash !== "" ||
      origin.username !== "" || origin.password !== "" ||
      origin.hostname.endsWith(".local") || origin.hostname === "localhost" ||
      /^\d+\.\d+\.\d+\.\d+$/.test(origin.hostname) ||
      !origin.hostname.includes(".")) {
    throw new EcfError("validation", "trusted Gateway must use an exact public HTTPS origin");
  }
  const permittedRef = input.bootstrap.binding.resolveApprovedPrivateTarget;
  // We cannot permit user-specified HTTP policy for this entrypoint:
  // the default loopback has NO verifiedCaller and can only expose PUBLIC
  // after an explicit operator confirmation. Authenticated/private fail closed.
  const now = input.now ?? (() => new Date().toISOString());
  const nowMs = Date.parse(now());
  const expiryMs = Date.parse(approval.expires_at);
  const edgeUntilMs = Date.parse(profile.approvedEdgeLeaseUntil);
  if (!Number.isFinite(nowMs) || !Number.isFinite(expiryMs) ||
      !Number.isFinite(edgeUntilMs) || edgeUntilMs < expiryMs ||
      edgeUntilMs - nowMs > 3_600_000 || edgeUntilMs <= nowMs) {
    throw new EcfError("validation", "operator external edge lease is absent/expired/unbounded");
  }
  if (expiryMs <= nowMs) {
    throw new EcfError("validation", "operator route approval expired");
  }
  const provider = createV06OperatorObservedIngressProvider({
    publicOrigin: profile.publicOrigin,
    approvedGuardIdentity: approval.approved_cell_ingress_identity,
    operatorSecret: input.bootstrap.binding.operator_bearer_secret,
    resolveApprovedPrivateTarget: permittedRef,
    approvedEdgeLeaseUntil: profile.approvedEdgeLeaseUntil,
    now,
  });
  return {
    approval,
    ensureVerifiedOperatorIngress: createV06VerifiedOperatorIngress({
      provider,
      publicOrigin: profile.publicOrigin,
      approvedGuardIdentity: approval.approved_cell_ingress_identity,
      operatorSecret: input.bootstrap.binding.operator_bearer_secret,
      now,
    }),
  };
}
