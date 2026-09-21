/**
 * createLocalNodeManager integration: embedded dev system → register pool node
 * → in-process agent heartbeat accepted → CP sees the node online → stop.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { buildSystem } from "../src/compose.ts";
import type { System } from "../src/compose.ts";
import { createLocalNodeManager } from "../src/local-nodes.ts";
import { CpClient } from "../src/http-client.ts";
import { CliConfigSchema } from "../src/config.ts";

describe("createLocalNodeManager (dev)", () => {
  it("starts an in-process agent the CP accepts, and stops it", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "ecf-localnodes-"));
    let system: System | null = null;
    try {
      const config = CliConfigSchema.parse({
        deployment: "dev",
        homeRegion: "fake-east",
        agentSecret: "test-secret",
        dbPath: path.join(tmp, "ecf.sqlite"),
        storage: { scheme: "fs", root: path.join(tmp, "storage") },
        providers: { fake: true },
        listen: { host: "127.0.0.1", port: 0 },
      });
      system = buildSystem(config, { dev: true, env: {} });
      await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
      system.cp.start();
      const addr = system.cp.api.server.address() as AddressInfo;
      const cpUrl = `http://127.0.0.1:${addr.port}`;

      const manager = createLocalNodeManager(system, cpUrl);
      expect(manager.list()).toHaveLength(0);

      const started = await manager.start({ node_id: "local-test", cpu: 2, memory_gib: 4 });
      expect(started.running).toBe(true);
      expect(manager.list().map((n) => n.node_id)).toEqual(["local-test"]);

      // The CP must see the node registered and online (heartbeat accepted).
      const admin = new CpClient({ baseUrl: cpUrl });
      const pool = await admin.poolNodes();
      const node = pool.nodes?.find((n) => n.node_id === "local-test");
      expect(node?.status).toBe("online");

      await manager.stop("local-test");
      expect(manager.list()).toHaveLength(0);
      await expect(manager.stop("local-test")).rejects.toThrow(/没有运行中/);
    } finally {
      await system?.dispose();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
