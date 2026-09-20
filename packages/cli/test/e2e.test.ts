/**
 * The AC1 + AC2 vertical slice as an automated test (§23, §27 "Generic Job
 * PASS / Evidence PASS"). Runs the SAME in-process full loop as `ecf e2e`:
 * control plane (sqlite tmp file + FsBackend tmp dir + FakeProvider) on an
 * ephemeral 127.0.0.1 port, a pool-role AgentLoop on ProcessRuntime, HTTP job
 * submission, then an artificial pool overflow onto an elastic FakeProvider
 * lease driven by a second (elastic-role) AgentLoop.
 *
 * No cloud, no external network (CONVENTIONS rule 7).
 */
import { describe, expect, it } from "vitest";
import { runE2e } from "../src/e2e.ts";
import type { E2eResult } from "../src/e2e.ts";

describe("ecf e2e — AC1 fixed pool + AC2 elastic overflow", () => {
  it(
    "completes the full local loop with all acceptance checks green",
    { timeout: 120_000 },
    async () => {
      const lines: string[] = [];
      const result: E2eResult = await runE2e({ log: (m) => lines.push(m) });

      // Surface the full check list on failure (operator-readable evidence).
      if (!result.pass) {
        console.error(result.checks.map((c) => `${c.pass ? "✓" : "✗"} ${c.name} — ${c.detail}`).join("\n"));
        console.error(lines.join("\n"));
      }

      const byName = new Map(result.checks.map((c) => [c.name, c]));
      const passed = (name: string): boolean => byName.get(name)?.pass === true;

      // Infrastructure came up.
      expect(byName.size).toBeGreaterThanOrEqual(15);
      expect(passed("control_plane_health")).toBe(true);
      expect(passed("pool_node_registered")).toBe(true);
      expect(passed("job1_submitted")).toBe(true);

      // ---- AC1: submit → fixed pool → runtime → command → artifact → cleanup
      expect(passed("AC1 job1 Completed")).toBe(true);
      expect(passed("AC1 job1 exit_code 0")).toBe(true);
      expect(passed("AC1 logs contain stdout marker")).toBe(true);
      expect(passed("AC1 artifact in storage (jobs/{id}/artifacts/)")).toBe(true);
      // AC10: artifact sha256 tracked end-to-end.
      expect(passed("AC10 artifact sha256 + size correct")).toBe(true);
      // §19 evidence: fixed_pool selection, spec hash, fallback chain, cost, runtime digest.
      expect(passed("AC1 evidence recorded")).toBe(true);
      expect(passed("AC1 evidence selected fixed_pool node")).toBe(true);
      expect(passed("AC1 evidence spec_hash matches stored spec")).toBe(true);
      expect(passed("AC1 evidence fallback_chain includes fixed_pool_capacity")).toBe(true);
      expect(passed("AC1 evidence estimated_cost non-null (§20 congestion-priced)")).toBe(true);
      expect(passed("AC1 evidence runtime digest matches (AC6)")).toBe(true);

      // ---- AC2: pool occupied → same contract → elastic overflow → release
      expect(passed("pool artificially occupied")).toBe(true);
      expect(passed("AC2 job2 placed on an elastic lease")).toBe(true);
      expect(passed("AC2 evidence selected elastic + provider fake")).toBe(true);
      expect(passed("AC2 fallback_chain shows fixed_pool_capacity stage")).toBe(true);
      expect(passed("AC2 rejections explain why not the fixed pool (§19)")).toBe(true);
      expect(passed("AC2 job2 Completed on elastic worker")).toBe(true);
      expect(passed("AC2 job2 exit_code 0")).toBe(true);
      expect(passed("AC2 logs contain elastic marker")).toBe(true);
      expect(passed("AC2 artifact uploaded by elastic worker")).toBe(true);
      expect(passed("AC2 lease released after job completion")).toBe(true);
      expect(passed("AC2 fake instance gone (no resource leak)")).toBe(true);

      expect(result.job1Id).toBeTruthy();
      expect(result.job2Id).toBeTruthy();
      expect(result.leaseId).toBeTruthy();
      expect(result.pass).toBe(true);
    },
  );
});
