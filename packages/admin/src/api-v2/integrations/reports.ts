/**
 * SEP04-D (#731) — read-only report/verification projections for the
 * integrations domain. All filesystem authority stays in
 * ../../inspection/local-reports.ts (CQ07B: fd-pinned, bounded, secret-
 * scrubbed); this module only shapes its already-sanitized results into
 * JSON wire forms and maps failure states onto typed HTTP statuses.
 * Partial or failed inspection is carried as UNKNOWN/truncated state — never
 * rendered as an empty success.
 */
import type { ReportListResult, ReportDetailResult } from "../../inspection/local-reports.ts";

export interface ReportListWire {
  ok: true;
  /** complete | truncated | unavailable — forwarded verbatim, never upgraded. */
  state: ReportListResult["state"];
  reports: { name: string; summary: string }[];
  examined: number;
  reason: string | null;
  observedAt: string;
}

export function projectReportList(result: ReportListResult, observedAt: string): ReportListWire {
  return {
    ok: true, state: result.state,
    reports: result.reports.map((r) => ({ name: r.name, summary: r.summary })),
    examined: result.examined, reason: result.reason, observedAt,
  };
}

export interface VerificationListWire {
  ok: true;
  state: ReportListResult["state"];
  /** Per-report verification token, exactly as sanitized by CQ07B. */
  results: { name: string; verification: string }[];
  examined: number;
  reason: string | null;
  observedAt: string;
}

/**
 * Verification parity is read-only and derives ONLY from the on-disk
 * verification reports themselves; no synthetic PASS/UNKNOWN is invented
 * when the directory cannot be fully read (state stays truncated/unavailable
 * and the summary field stays an empty string, not a fake verdict).
 */
export function projectVerificationList(result: ReportListResult, observedAt: string): VerificationListWire {
  return {
    ok: true, state: result.state,
    results: result.reports.map((r) => ({ name: r.name, verification: r.summary })),
    examined: result.examined, reason: result.reason, observedAt,
  };
}

/** CQ07B detail states onto typed JSON statuses; traversal/unreadable stays closed. */
export function reportDetailStatus(state: ReportDetailResult["state"]): number {
  return state === "not_found" ? 404
    : state === "too_large" ? 413
    : state === "invalid" ? 422
    : 503;
}

export interface ReportDetailWire {
  ok: true;
  name: string;
  /** Already redacted/bounded JSON value from CQ07B — safe to embed as JSON. */
  report: unknown;
  observedAt: string;
}
