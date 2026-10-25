/**
 * T07 test helper: a minimal AF_UNIX listener that stays alive until the
 * test SIGKILLs it. Tests use this to leave a REAL stale socket file
 * behind — an in-process server.close() unlinks its own socket on Linux,
 * so staleness after a crashed predecessor cannot be manufactured by
 * closing a listener in the test process.
 *
 * Usage: node stale-listener.mjs <socketPath>   (prints READY once bound)
 */
import { createServer } from "node:net";

const [socketPath] = process.argv.slice(2);
if (typeof socketPath !== "string" || socketPath.length === 0) {
  console.error("stale-listener: socket path argument required");
  process.exit(2);
}
const server = createServer(() => {});
server.listen(socketPath, () => { console.log("READY"); });
