// INT001 harness — shared driver helpers: API client over the admin
// application surface (session/CSRF + machine Bearer), raw-artifact writer,
// steps.tsv appender. Runs on either host (WSL or Windows); never logs or
// persists credential VALUES into artifacts.
import { appendFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";

export function artifactDir(runDir) {
  mkdirSync(runDir, { recursive: true });
  mkdirSync(path.join(runDir, "raw"), { recursive: true });
  return runDir;
}

/** Write a raw JSON artifact (already-sanitized observation data). */
export function writeJson(runDir, name, data) {
  const file = path.join(runDir, "raw", name.endsWith(".json") ? name : `${name}.json`);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  return `raw/${path.basename(file)}`;
}

export function appendStep(runDir, journey, step, leg, verdict, detail) {
  const esc = (s) => String(s).replaceAll("\t", " ").replaceAll("\r", " ").replaceAll("\n", " ");
  appendFileSync(path.join(runDir, "steps.tsv"), `${esc(journey)}\t${esc(step)}\t${esc(leg)}\t${esc(verdict)}\t${esc(detail)}\n`);
}

export function stepsHeader(runDir) {
  // Idempotent: multiple journeys append to ONE steps.tsv per run dir.
  const file = path.join(runDir, "steps.tsv");
  if (!existsSync(file)) writeFileSync(file, "journey\tstep\tleg\tverdict\tdetail\n");
}

/** fetch wrapper returning {status, body, headers}; JSON when parseable. */
export async function call(method, url, { headers = {}, payload } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...headers, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text.slice(0, 2000);
  }
  return { status: res.status, body, headers: Object.fromEntries(res.headers) };
}

/**
 * Admin application-API client bound to one credential shape.
 * mode "session" needs { cookie, csrf } (mutations carry _csrf);
 * mode "bearer" needs { token }.
 */
export function api(adminUrl, auth) {
  const headers = auth.mode === "session"
    ? { cookie: auth.cookie }
    : { authorization: `Bearer ${auth.token}` };
  return {
    async get(p) {
      return call("GET", `${adminUrl}${p}`, { headers });
    },
    async post(p, body) {
      const payload = auth.mode === "session" && body != null && typeof body === "object"
        ? { ...body, _csrf: auth.csrf }
        : body;
      return call("POST", `${adminUrl}${p}`, { headers, payload });
    },
  };
}

export const API_VERSION = "0.4.0-api001-r1";
export const WORKSPACE = {
  root: "/workspace",
  excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"],
};

export function nowIso() {
  return new Date().toISOString();
}

export async function waitFor(fn, { timeoutMs = 10000, intervalMs = 300, describe = () => "" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last != null && last !== false) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last;
}
