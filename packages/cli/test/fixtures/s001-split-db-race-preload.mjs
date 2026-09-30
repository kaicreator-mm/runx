/**
 * S001 test-only coordination preload (R4, #33 P2-1 per review comment
 * 5914570744). Loaded ONLY by the S-T10 child processes via `node --import`;
 * no production source imports this file and it is inert unless
 * ECF_S001_RACE_DIR is set.
 *
 * Purpose: make the operationally reachable split-CP / shared-admin-DB
 * bootstrap race DETERMINISTICALLY hit the check-then-act window inside the
 * REAL, unmodified production path
 * (`ecf admin` → createAdminServer → AdminStore.ensureBootstrapAdmin():
 * hasUsers() empty-read, then createUser() insert). The production
 * code is not modified: this preload only wraps `node:sqlite`
 * DatabaseSync.prototype.prepare for the exact statements involved and adds
 * cross-process coordination AFTER both processes have genuinely observed an
 * empty users table and BEFORE either inserts — the coordination the R3
 * review prescribed ("test-only coordination after both empty-user
 * observations and before insert").
 *
 * Marker protocol (all files in ECF_S001_RACE_DIR):
 *   empty-read-<pid>   written by a child right after its production
 *                      ensureBootstrapAdmin empty-read returned n=0
 *                      (occurrence 2 of the COUNT query; occurrence 1 is the
 *                      admin.ts fresh-DB probe and is NOT coordinated).
 *   leader.lock        O_EXCL-created: the first child past the barrier
 *                      leads the insert.
 *   inserted.marker    written after the leading child's
 *                      "INSERT INTO users" statement completed (commit or
 *                      throw). The follower is only released after seeing
 *                      it, so the follower's insert deterministically hits
 *                      the UNIQUE(username) fail-closed backstop.
 */
import { appendFileSync, closeSync, existsSync, openSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const raceDir = process.env.ECF_S001_RACE_DIR;
if (raceDir) {
  const peers = Number(process.env.ECF_S001_RACE_PEERS ?? "2");
  const trace = (event) => {
    try {
      appendFileSync(`${raceDir}/trace-${process.pid}.log`, `${Date.now()} ${event}\n`);
    } catch {
      /* trace is best-effort */
    }
  };
  const sleepSync = (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  };
  const waitFor = (predicate, deadlineMs) => {
    const deadline = Date.now() + deadlineMs;
    while (!predicate()) {
      if (Date.now() > deadline) return false;
      sleepSync(20);
    }
    return true;
  };

  let emptyReadsSeen = 0; // per-process: 1 = admin.ts probe, 2 = ensureBootstrapAdmin
  const origPrepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    const stmt = origPrepare.call(this, sql, ...rest);
    if (sql !== "SELECT COUNT(*) AS n FROM users" && !sql.startsWith("INSERT INTO users ")) return stmt;

    if (sql.startsWith("INSERT INTO users ")) {
      // Record when the leading child's bootstrap insert statement has fully
      // completed (autocommit commit happens inside run()).
      const origRun = stmt.run.bind(stmt);
      stmt.run = (...runArgs) => {
        trace("insert-begin");
        try {
          return origRun(...runArgs);
        } finally {
          trace("insert-done");
          try {
            writeFileSync(`${raceDir}/inserted.marker`, String(process.pid));
          } catch {
            /* evidence marker is best-effort */
          }
        }
      };
      return stmt;
    }

    // Empty-read COUNT statement. Occurrence 2 is the production
    // ensureBootstrapAdmin() read — coordinate right after the genuine
    // observation, before the caller proceeds to createUser().
    emptyReadsSeen += 1;
    if (emptyReadsSeen !== 2) return stmt;
    const origGet = stmt.get.bind(stmt);
    stmt.get = (...getArgs) => {
      const row = origGet(...getArgs);
      if (!row || row.n !== 0) return row; // non-empty: no race window to exercise
      // Genuine empty-user observation by this real process. Record it, then
      // wait until EVERY peer has also observed empty before anyone inserts.
      try {
        writeFileSync(`${raceDir}/empty-read-${process.pid}`, `n=0 at ${new Date().toISOString()}`);
      } catch {
        /* evidence marker is best-effort */
      }
      trace("empty-read-observed");
      const emptyMarkers = () =>
        readdirSync(raceDir).filter((f) => f.startsWith("empty-read-")).length;
      const barrierOk = waitFor(() => emptyMarkers() >= peers, 60_000);
      trace(`barrier-exit ok=${barrierOk}`);
      // Leader election: first child past the barrier O_EXCL-creates the lock.
      let leader = false;
      try {
        const fd = openSync(`${raceDir}/leader.lock`, "wx");
        writeSync(fd, Buffer.from(String(process.pid)));
        closeSync(fd);
        leader = true;
      } catch {
        leader = false;
      }
      trace(`leader=${leader}`);
      // Follower: hold the check-then-act window open until the leader's
      // insert has committed, then proceed anyway — the production
      // UNIQUE(username) backstop must fail it closed. The short settle wait
      // only absorbs Windows journal-file deletion latency so the follower
      // deterministically observes the UNIQUE violation instead of a
      // transient SQLITE_BUSY from the leader's just-finished commit.
      if (!leader) {
        const markerSeen = waitFor(() => existsSync(`${raceDir}/inserted.marker`), 60_000);
        trace(`follower-released marker=${markerSeen}`);
        if (markerSeen) sleepSync(250);
      }
      return row;
    };
    return stmt;
  };
}
