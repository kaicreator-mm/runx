/**
 * RES002 node-local typed checkpoint_restore_install seam.
 *
 * Mirrors the CP-side command schema in @ecf/control-plane
 * (resume-orchestration.ts) — the checkpoint-capture.ts precedent of a CP
 * module + node-local mirror, so the S0 Environment command/result wire stays
 * untouched and no S0 contract edit is needed. The strict schema rejects any
 * command carrying a workspace root path, a raw caller storage key, or any
 * unsupported field; the node handler parses with THIS module and invokes
 * ONLY the SEC1-narrowed `createCheckpointRestorer` port (the staged-proof
 * helpers are package-internal and unauthorized for RES002).
 */
import { z } from "zod";
import {
  AllocationRefSchema,
  CheckpointDescriptorSchema,
  CheckpointRestoreRequestSchema,
  IdSchema,
  WorkspaceManifestLimitsSchema,
} from "@ecf/contracts";
import type { CheckpointRestoreOutcome } from "./checkpoint-restore.ts";

export const CheckpointRestoreInstallCommandSchema = z
  .object({
    command_kind: z.literal("checkpoint_restore_install"),
    command_id: IdSchema,
    tenant: z.string().min(1),
    env_id: IdSchema,
    generation: z.number().int().min(1),
    owner_id: IdSchema,
    agent_incarnation_id: z.string().min(1),
    op_id: IdSchema,
    operation_token: z.string().min(1),
    allocation: AllocationRefSchema,
    checkpoint_id: IdSchema,
    checkpoint_revision: z.number().int().min(1),
    descriptor: CheckpointDescriptorSchema,
    request: CheckpointRestoreRequestSchema,
    runtime_limits: WorkspaceManifestLimitsSchema,
  })
  .strict();
export type CheckpointRestoreInstallCommand = z.infer<typeof CheckpointRestoreInstallCommandSchema>;

/**
 * Handler-level refusal (RES002-local class, distinct from every CHK003
 * `CheckpointRestoreStatus`). It reports seam-level refusal only — never a
 * restore outcome, never READY-adjacent progress.
 */
export interface CheckpointRestoreInstallRefusal {
  status: "RESTORE_INSTALL_REFUSED";
  reason: string;
}

export type CheckpointRestoreInstallOutcome = CheckpointRestoreOutcome | CheckpointRestoreInstallRefusal;

export function isCheckpointRestoreInstallRefusal(
  outcome: CheckpointRestoreInstallOutcome,
): outcome is CheckpointRestoreInstallRefusal {
  return outcome.status === "RESTORE_INSTALL_REFUSED";
}
