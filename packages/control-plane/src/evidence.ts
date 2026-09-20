/**
 * Evidence query helpers (§19, AC10): every placement is explainable —
 * why not the fixed pool, why this instance, why fallback, what it cost.
 */
import { EcfError } from "@ecf/contracts";
import type { PlacementDecision, PlacementEvidence, Rejection } from "@ecf/contracts";
import type { EvidencePatch, Store } from "./store/sqlite.ts";

export class EvidenceService {
  private readonly store: Store;

  constructor(deps: { store: Store }) {
    this.store = deps.store;
  }

  record(decision: PlacementDecision): void {
    this.store.insertEvidence(decision);
  }

  update(decisionId: string, patch: EvidencePatch): void {
    this.store.updateEvidence(decisionId, patch);
  }

  get(decisionId: string): PlacementEvidence | undefined {
    return this.store.getEvidence(decisionId);
  }

  /** Full evidence trail for a job (§19 decision + what actually happened). */
  forJob(jobId: string): PlacementEvidence[] {
    return this.store.listEvidenceForJob(jobId);
  }

  latestForJob(jobId: string): PlacementEvidence | undefined {
    const all = this.forJob(jobId);
    return all.length > 0 ? all[all.length - 1] : undefined;
  }

  requireLatestForJob(jobId: string): PlacementEvidence {
    const latest = this.latestForJob(jobId);
    if (!latest) throw new EcfError("not_found", `no placement evidence for job ${jobId}`);
    return latest;
  }

  /** §19 "为什么没有用固定池?" — pool-stage rejections across all attempts. */
  whyNotFixedPool(jobId: string): Rejection[] {
    const out: Rejection[] = [];
    for (const ev of this.forJob(jobId)) {
      for (const r of ev.decision.rejections) {
        if (r.stage === "fixed_pool_capacity") out.push(r);
      }
    }
    return out;
  }

  /** Decision-only history, ordered by time (one row per placement attempt). */
  placementHistory(jobId: string): PlacementDecision[] {
    return this.forJob(jobId).map((ev) => ev.decision);
  }
}
