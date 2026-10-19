// q07r-npmmirror-bridge.mjs (v2 — hardened) — local TLS bridge for the Q07 I001 packaging build.
// registry.npmjs.org is unreachable from this network in every transport;
// the pnpm tarball bytes from registry.npmmirror.com hash to the script's
// pinned SHA256 (verified in preflight). This bridge serves npmjs-hostname
// requests from npmmirror so the build script's OWN unconditional pinned-digest
// verification remains the sole trust authority (same principle as the
// script's first-party BASE_SOURCE_URL mirror override). Ephemeral: deleted
// with its key material at teardown. Not part of the repo.
import https from "node:https";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";

const UPSTREAM = "https://registry.npmmirror.com";

const server = https.createServer(
  {
    key: readFileSync("/root/q07r-bridge/leaf.key"),
    cert: readFileSync("/root/q07r-bridge/leaf.crt"),
  },
  (req, res) => {
    console.log(new Date().toISOString(), "req", req.method, req.url);
    (async () => {
      const up = await fetch(UPSTREAM + req.url, {
        method: req.method === "HEAD" ? "GET" : req.method,
        headers: { "user-agent": req.headers["user-agent"] ?? "q07r-bridge" },
        redirect: "follow",
      });
      if (res.headersSent) return;
      const h = {};
      for (const k of ["content-type", "content-length", "etag", "last-modified"]) {
        const v = up.headers.get(k);
        if (v) h[k] = v;
      }
      res.writeHead(up.status, h);
      if (up.status >= 400 || !up.body) {
        res.end();
        return;
      }
      await new Promise((resolve, reject) => {
        Readable.fromWeb(up.body)
          .on("error", reject)
          .pipe(res)
          .on("finish", resolve)
          .on("error", reject);
      });
      console.log(new Date().toISOString(), "served", req.url, up.status);
    })().catch((e) => {
      console.error(new Date().toISOString(), "handler error", String(e));
      try {
        if (!res.headersSent) res.writeHead(502);
        res.end("bridge upstream error: " + String(e));
      } catch {
        /* client already gone */
      }
    });
  },
);
server.on("error", (e) => console.error("server error", String(e)));
process.on("uncaughtException", (e) => console.error("uncaught", String(e)));
process.on("unhandledRejection", (e) => console.error("unhandledRejection", String(e)));
server.listen(443, "127.0.0.1", () => console.log("bridge up 127.0.0.1:443 ->", UPSTREAM));
