/**
 * The AGENT stand-in for the watchdog process-independence proof. Runs as a
 * REAL separate node process; the test SIGKILLs it. It composes the
 * GateWatchdogService exactly like the production entry does (spawn the
 * independent child, hand off the gated binding), then keeps the enforcement
 * heartbeat fresh the way the gate monitor does (the heartbeat file write the
 * GateRuntime performs through its executor) until it is killed.
 *
 * usage: node watchdog-agent-fixture.ts <runDir> <heartbeatPath> <uptimeFile> <linksDir>
 */
import { readFile, writeFile } from "node:fs/promises";
import { GateWatchdogService } from "../../src/supervisor/index.ts";

async function main(): Promise<void> {
  const [runDir, heartbeatPath, uptimeFile, linksDir] = process.argv.slice(2);
  if (runDir == null || heartbeatPath == null || uptimeFile == null || linksDir == null) {
    console.error("usage: watchdog-agent-fixture.ts <runDir> <heartbeatPath> <uptimeFile> <linksDir>");
    process.exit(2);
  }
  const svc = new GateWatchdogService({
    runDir,
    heartbeatPath,
    staleThresholdMs: 500,
    pollMs: 60,
    startTimeoutMs: 20_000,
    ackTimeoutMs: 10_000,
    extraArgs: ["--uptime-file", uptimeFile, "--fixture-links", linksDir],
    warn: (m) => console.error(`[fixture-agent] ${m}`),
  });
  await svc.start();
  await svc.handoff({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" });
  console.log(`AGENT_READY watchdog_pid=${svc.pid}`);

  // The gate monitor's heartbeat refresh: publish the node monotonic clock
  // into the heartbeat file (the GateRuntime heartbeatPath seam).
  const refresh = async (): Promise<void> => {
    try {
      const uptime = await readFile(uptimeFile, "utf8");
      await writeFile(heartbeatPath, uptime.trim());
    } catch {
      /* keep the agent alive; the test controls the clock */
    }
  };
  const timer = setInterval(() => void refresh(), 50);
  // Keep the process alive until SIGKILLed by the test.
  const keepalive = setInterval(() => {}, 60_000);
  const cleanup = (): void => {
    clearInterval(timer);
    clearInterval(keepalive);
  };
  process.on("SIGTERM", () => {
    cleanup();
    void svc.stop().then(() => process.exit(0));
  });
}

main().catch((err: unknown) => {
  console.error("[fixture-agent] fatal:", err);
  process.exit(1);
});
