/**
 * T11 (#614, AD-6) — v0.6 Service RUNNING evidence wire schema, the neutral
 * LEAF home of V06RunningEvidenceSchema / V06RunningEvidence.
 *
 * Extracted from v06-service-lifecycle.ts so the ENV003 environment agent
 * registry (environment-agent-registry.ts) can consume the schema WITHOUT a
 * runtime import edge into the v06 service lifecycle module — that edge was
 * half of the registry ↔ v06-service-* runtime import cycle. The lifecycle
 * module re-exports these bindings for every pre-extraction import path, so
 * `===` identity holds across all consumers (F0). This leaf depends only on
 * zod — no control-plane imports.
 */
import { z } from "zod";

/** Authenticated ENV003 wire payload; no caller-supplied extra authority. */
export const V06RunningEvidenceSchema = z.object({
  service_id: z.string().min(1).max(128),
  env_id: z.string().min(1).max(128),
  execution_id: z.string().min(1).max(128),
  owner_id: z.string().min(1).max(128),
  generation: z.number().int().positive(),
  lease_id: z.string().min(1).max(128),
  epoch: z.number().int().positive(),
  agent_incarnation_id: z.string().min(1).max(128),
  workload_container_id: z.string().min(1).max(256),
  enforcer_id: z.string().min(1).max(128),
  checked_at: z.string().datetime({ offset: true }),
  live_container_and_gate_verified: z.literal(true),
}).strict();

export interface V06RunningEvidence {
  service_id: string; env_id: string; execution_id: string;
  owner_id: string; generation: number; lease_id: string; epoch: number;
  agent_incarnation_id: string; workload_container_id: string;
  enforcer_id: string; checked_at: string;
  live_container_and_gate_verified: true;
}
