/**
 * Agent log ingestion — real-agent-shaped round-trip over REAL HTTP (#222,
 * v0.4-LOGS-1, AC-LOG-2).
 *
 * Authority adjudication (AC-LOG-1): S0 (@ecf/contracts LogChunkSchema) is the
 * frozen schema; the ingestion route parses z.array(LogChunkSchema) — the
 * authority side — while the shipper's former `{ chunks }` envelope existed
 * nowhere in S0 and 400'd every real batch (CLI workaround W1 patched the wire
 * as a stopgap). This file proves the aligned shipper now talks to the real
 * route with PLAIN fetch — no logFixingFetch workaround — end to end:
 *
 *   (a) LogStreamer + HttpControlPlaneClient.sendLogs (the production shipper
 *       path) → POST /v1/agent/logs accepts → chunks stored and retrievable
 *       through the logs family route the UI uses (GET /v1/jobs/:id/logs),
 *       including after_seq pagination and (job_id, seq) dedupe on redelivery.
 *   (b) malformed chunk → typed-rejected 400 at the route, surfaced to the
 *       shipper, nothing stored.
 *   (c) oversized batch → bounded by the existing route policy (Fastify
 *       default 1 MiB bodyLimit): just-under passes, just-over is 413 —
 *       no bound regression in either direction.
 *
 * Hermetic: sqlite + fs storage in a tmp dir, FakeProvider, 127.0.0.1:0 —
 * no cloud, no external network (CONVENTIONS rule 7).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { LogChunk, LogEntry } from "@ecf/contracts";
import { HttpControlPlaneClient, LogStreamer } from "@ecf/node-agent";
import { CliConfigSchema } from "../src/config.ts";
import { buildSystem } from "../src/compose.ts";
import type { System } from "../src/compose.ts";
import { CpClient } from "../src/http-client.ts";

const ADMIN_TOKEN = "logs-test-admin-token";
const AGENT_SECRET = "logs-test-agent-secret";
const NODE_ID = "logs-test-node";
const PLACEHOLDER_DIGEST = `sha256:${"a".repeat(64)}`;

function makeSpec(idempotencyKey: string): Record<string, unknown> {
  return {
    job: { idempotency_key: idempotencyKey, tenant: "default", source: "generic" },
    compute: {
      cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, arch: "x86_64",
      interruptible: false, max_seconds: 600, isolation: "vm_or_trusted_pool",
      regions: [], capabilities: [], billing: ["on_demand"],
    },
    runtime: { image: "registry.local/logs-test/node", digest: PLACEHOLDER_DIGEST },
    storage: {},
    network: { egress_class: "none", budget_action: "deny" },
    execution: { command: ["true"], timeout_seconds: 60, side_effects: "none", env: {} },
  };
}

/** The logs family route the UI/UX002 channel reads (§15 public Job API). */
async function getLogs(cpUrl: string, jobId: string, afterSeq?: number): Promise<LogEntry[]> {
  const url = afterSeq === undefined
    ? `${cpUrl}/v1/jobs/${jobId}/logs`
    : `${cpUrl}/v1/jobs/${jobId}/logs?after_seq=${afterSeq}`;
  const res = await fetch(url);
  expect(res.status).toBe(200);
  return ((await res.json()) as { logs: LogEntry[] }).logs;
}

describe("agent log ingestion round-trip (real HTTP, no wire workaround)", () => {
  it(
    "sendLogs → route accepts → stored logs retrievable via GET /v1/jobs/:id/logs",
    { timeout: 60_000 },
    async () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), "ecf-logs-"));
      let system: System | null = null;
      try {
        // ---- bring up the control plane exactly like `ecf e2e` does -------
        const config = CliConfigSchema.parse({
          deployment: "logs-test",
          homeRegion: "fake-east",
          agentSecret: AGENT_SECRET,
          adminToken: ADMIN_TOKEN,
          dbPath: path.join(tmpDir, "ecf.sqlite"),
          storage: { scheme: "fs", root: path.join(tmpDir, "storage") },
          providers: { fake: true },
          listen: { host: "127.0.0.1", port: 0 },
          tuning: {
            intervals: { schedulerMs: 60_000, renewMs: 60_000, observeMs: 60_000, sweeperMs: 60_000, poolMs: 60_000, catalogMs: 600_000 },
            heartbeatIntervalSeconds: 1,
          },
        });
        system = buildSystem(config, { dev: true, env: {} });
        await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
        system.cp.start();
        const addr = system.cp.api.server.address();
        if (typeof addr !== "object" || addr === null) throw new Error("control plane did not bind an address");
        const cpUrl = `http://127.0.0.1:${(addr as AddressInfo).port}`;

        const admin = new CpClient({ baseUrl: cpUrl, token: ADMIN_TOKEN });
        expect((await admin.health()).ok).toBe(true);
        await admin.registerPoolNode({
          node_id: NODE_ID, name: "logs test node", arch: "x86_64", isolation: "trusted_pool",
          cpu_total: 4, memory_gib_total: 8, region: "fake-east",
        });

        const submitted = await admin.submitJob(makeSpec(`logs-rt-${Date.now()}`));
        const jobId = submitted.job.job_id as string;

        // ---- the REAL shipper path: production client, PLAIN fetch ---------
        // (deliberately NOT wrapped in the CLI's logFixingFetch workaround —
        // the aligned wire shape must work without it.)
        const agentToken = system.cp.gateway.issueToken("logs-agent", NODE_ID, 1);
        const client = new HttpControlPlaneClient(cpUrl, agentToken);

        // Real agents register by heartbeat first (§8.1 / §17.3 epoch fence).
        const hb = await client.heartbeat({
          agent_id: "logs-agent", lease_id: NODE_ID, epoch: 1, role: "pool", state: "idle",
          running_job_id: null, idle_since: null, node_image_revision: null, resources: null,
          observed_at: new Date().toISOString(), agent_version: "0.1.0",
        });
        expect(hb.epoch_ok).toBe(true);

        // (a) LogStreamer buffers → chunks → sendLogs → route → store.
        const streamer = new LogStreamer(
          client,
          { job_id: jobId, job_attempt: 1, lease_id: NODE_ID, epoch: 1 },
          { maxChunkBytes: 64, flushMs: 60_000 }, // timer never fires; flushAll drives
        );
        try {
          streamer.write("stdout", "line-one\n".repeat(10));
          streamer.write("stderr", "warn-two\n".repeat(10));
          streamer.write("stdout", "tail-three\n");
          await streamer.flushAll();
        } finally {
          await streamer.flushAll(); // idempotent stop; clears the timer
        }
        expect(streamer.droppedCount).toBe(0);
        expect(streamer.pendingCount).toBe(0);

        const stored = await getLogs(cpUrl, jobId);
        expect(stored.length).toBeGreaterThanOrEqual(3); // split by maxChunkBytes + streams
        expect(stored.map((l) => l.seq)).toEqual([...stored.map((l) => l.seq)].sort((a, b) => a - b));
        expect(stored.map((l) => l.text).join("")).toBe("line-one\n".repeat(10) + "warn-two\n".repeat(10) + "tail-three\n");
        expect(stored.every((l) => ["stdout", "stderr"].includes(l.stream))).toBe(true);
        expect(stored.filter((l) => l.stream === "stderr").every((l) => l.text.includes("warn-two"))).toBe(true);

        // The UI pagination cursor (after_seq) walks the family route.
        const firstSeq = stored[0]?.seq;
        expect(firstSeq).toBeDefined();
        const tailed = await getLogs(cpUrl, jobId, firstSeq);
        expect(tailed).toHaveLength(stored.length - 1);
        expect((tailed[0]?.seq ?? -1)).toBeGreaterThan(firstSeq ?? -1);

        // Redelivery of the SAME chunks (retry-safe seqs, §11) dedupes.
        const all = stored.map((l): LogChunk => ({
          job_id: jobId, job_attempt: 1, lease_id: NODE_ID, epoch: 1,
          seq: l.seq, stream: l.stream, text: l.text, at: l.at,
        }));
        await client.sendLogs(all); // must resolve (200 { accepted: 0, duplicates: n })
        expect((await getLogs(cpUrl, jobId)).length).toBe(stored.length);

        // (b) malformed chunk → typed-rejected at the route, surfaced to the
        // shipper, nothing extra stored.
        const malformed = {
          job_id: jobId, job_attempt: 1, lease_id: NODE_ID, epoch: 1,
          seq: 9_999, stream: "not-a-stream", text: "x", at: new Date().toISOString(),
        } as unknown as LogChunk;
        await expect(client.sendLogs([malformed])).rejects.toThrow(/HTTP 400/);
        await expect(client.sendLogs([malformed])).rejects.toThrow(/validation/);
        expect((await getLogs(cpUrl, jobId)).find((l) => l.seq === 9_999)).toBeUndefined();

        // (c) oversized bounded per the existing route policy — Fastify's
        // default 1 MiB bodyLimit — no regression in either direction.
        const overhead = 512; // JSON envelope + non-text fields, generous margin
        const under = "x".repeat(1_048_576 - overhead);
        await client.sendLogs([{
          job_id: jobId, job_attempt: 1, lease_id: NODE_ID, epoch: 1,
          seq: 20_000, stream: "stdout", text: under, at: new Date().toISOString(),
        }]); // just-under passes → the bound was not over-tightened
        const over = "x".repeat(1_048_576 + overhead);
        await expect(client.sendLogs([{
          job_id: jobId, job_attempt: 1, lease_id: NODE_ID, epoch: 1,
          seq: 20_001, stream: "stdout", text: over, at: new Date().toISOString(),
        }])).rejects.toThrow(/HTTP 413/); // just-over stays bounded
      } finally {
        try {
          await system?.dispose();
        } catch {
          /* best-effort */
        }
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
