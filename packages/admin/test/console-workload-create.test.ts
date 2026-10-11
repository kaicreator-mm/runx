/** U03 #283 — source-only SSR kernel + module route oracle matrix. */
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import {
  JOB_FROM_REVISION_CONTRACT_VERSION,
  jobFromRevisionIntentFingerprint,
  parseJobFromRevisionRequest,
} from "@ecf/contracts";
import type { UiAuth, UiApiCall, UiPageContext } from "../src/ui/menu.ts";
import {
  ADMIN_JFR_PATH, WORKLOAD_CREATE_PATH,
  parseWorkloadCreateForm, readVerifiedWorkloadRevision, renderWorkloadCreate,
  verifiedReadyRevision, workloadCreateUiModule,
} from "../src/ui/console-workload-create.ts";

const TENANT = "default";
const FOREIGN = "tenant-foreign";
const csrf = "u03-real-csrf";
const now = "2026-10-11T10:30:00Z";
const ownReady = {
  revision_id: "rev-u03-ready", tenant: TENANT, state: "READY",
  publication: { complete: true, platform_verified: true, verified_at: now },
  repository: "example.invalid/private", manifest_digest: "sha256:" + "a".repeat(64),
};
const session: UiAuth = {
  user: { id: 42, username: "operator", role: "operator", tenant: TENANT, created_at: now, disabled: false },
  csrf, via: "session",
};

function goodForm(extra: Record<string, unknown> = {}) {
  return {
    revision_id: ownReady.revision_id,
    idempotency_key: "u03-keep-key-1",
    cpu: "2", memory_gib: "4", max_seconds: "900", timeout_seconds: "600",
    argv: "node\n--version", _csrf: csrf,
    ...extra,
  };
}

function validAccepted(body: Record<string, unknown>, extras: Record<string, unknown> = {}) {
  const parsed = parseJobFromRevisionRequest(body);
  if (!parsed.ok) throw new Error("expected valid C01 request");
  return {
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    revision_id: parsed.request.revision_id,
    idempotency_key: parsed.request.idempotency_key,
    job_id: "job-u03-admitted",
    fingerprint: jobFromRevisionIntentFingerprint(parsed.request),
    created: true,
    accepted_at: now,
    ...extras,
  };
}

describe("U03 verified readiness is always CP-derived, not browser asserted", () => {
  const denied = [
    { ...ownReady, state: "BUILDING" },
    { ...ownReady, state: "FAILED" },
    { ...ownReady, state: "PUBLICATION_AMBIGUOUS" },
    { ...ownReady, publication: { ...ownReady.publication, complete: false } },
    { ...ownReady, publication: { ...ownReady.publication, platform_verified: false } },
    { ...ownReady, publication: { ...ownReady.publication, verified_at: "invalid" } },
    { ...ownReady, tenant: FOREIGN },
  ];
  for (const revision of denied) {
    it(`fails closed state=${revision.state}, tenant=${revision.tenant}, publication=${JSON.stringify(revision.publication)}`, () => {
      expect(verifiedReadyRevision({ runtime_revision: revision }, TENANT)).toBeNull();
    });
  }
  it("READY of correct authenticated tenant with verified published evidence is visible", () => {
    expect(verifiedReadyRevision({ runtime_revision: ownReady }, TENANT)?.revision_id).toBe(ownReady.revision_id);
  });
  it("GET revision rejects untrusted revision-id paths without CP effects", async () => {
    const calls: string[] = [];
    const api: UiApiCall = async (_method, url) => {
      calls.push(url);
      return { status: 200, body: { runtime_revision: ownReady } };
    };
    expect(await readVerifiedWorkloadRevision(api, "../foreign?tenant=1", TENANT)).toBeNull();
    expect(calls).toHaveLength(0);
    expect(await readVerifiedWorkloadRevision(api, ownReady.revision_id, TENANT)).not.toBeNull();
    expect(calls).toHaveLength(1);
  });
  it("stale/unavailable CP revision is not guessed READY or false empty success", async () => {
    expect(await readVerifiedWorkloadRevision(async () => ({ status: 503, body: {} }), ownReady.revision_id, TENANT)).toBeNull();
    expect(await readVerifiedWorkloadRevision(async () => { throw Error("network down"); }, ownReady.revision_id, TENANT)).toBeNull();
  });
});

describe("U03 SSR form projection is escaped, bounded and role truthful", () => {
  function render(role: string, ready: boolean) {
    return renderWorkloadCreate({
      role, revision: ready ? ownReady as never : null,
      csrfFieldHtml: `<input type="hidden" name="_csrf" value="${csrf}">`,
      form: {
        revisionId: "rev-u03-ready", idempotencyKey: "ui-stable-123", cpu: "1",
        memoryGiB: "2", maxSeconds: "600", timeoutSeconds: "600", argv: "node\n--version",
      },
    });
  }
  it("operator receives server-side POST and idempotency key; 390px-safe wrapping, no mandatory JS", () => {
    const html = render("operator", true);
    expect(html).toContain('method="post"');
    expect(html).toContain('action="/workloads/new"');
    expect(html).toContain('name="_csrf"');
    expect(html).toContain('value="ui-stable-123"');
    expect(html).toContain("flex-wrap:wrap");
    expect(html).toContain('data-verified-ready="true"');
    expect(html).not.toContain('name="tenant"');
    expect(html).not.toContain('name="digest"');
    expect(html).not.toContain('name="runtime"');
    expect(html).toContain('href="/environments/new"');
    expect(html).toContain('href="/jobs"');
  });
  it("viewer has zero submit control DOM (not merely hidden)", () => {
    expect(render("viewer", true)).not.toContain('data-ssr-workload-form');
    expect(render("viewer", true)).not.toContain('button type="submit">提交负载');
  });
  it("unready revision disables all mutation controls", () => {
    expect(render("operator", false)).not.toContain('data-ssr-workload-form');
    expect(render("operator", false)).toContain('data-verified-ready="false"');
  });
  it("does not echo revision/image/secret values as active HTML", () => {
    const html = renderWorkloadCreate({
      role: "operator", csrfFieldHtml: "", revision: ownReady as never,
      form: { revisionId: 'rev-x"><script>alert(1)</script>', idempotencyKey: "x<svg>", cpu: "1",
        memoryGiB: "2", maxSeconds: "600", timeoutSeconds: "600", argv: 'node\n"><img src=x onerror=alert(1)>' },
    });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<svg>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;svg&gt;");
  });
  it("accepted A01 Job is Queued, never terminal or background-finished", () => {
    const html = renderWorkloadCreate({
      role: "operator", csrfFieldHtml: "", revision: ownReady as never,
      form: { revisionId: ownReady.revision_id, idempotencyKey: "key", cpu: "1", memoryGiB: "2",
        maxSeconds: "600", timeoutSeconds: "600", argv: "node" },
      accepted: { jobId: "job-ok", created: false, idempotencyKey: "key" },
    });
    expect(html).toContain('data-job-state="Queued"');
    expect(html).toContain('data-job-terminal="false"');
    expect(html).toContain("原负载");
    expect(html).not.toContain('data-job-terminal="true"');
  });
});

describe("U03 workload input contract", () => {
  it("returns exactly strict C01 compute/execution intent with no raw OCI authority", () => {
    const parsed = parseWorkloadCreateForm(goodForm());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.request["revision_id"]).toBe(ownReady.revision_id);
    expect(parsed.request["execution"]).toMatchObject({
      command: ["node", "--version"], side_effects: "none",
    });
    expect(Object.keys(parsed.request)).not.toContain("tenant");
    expect(Object.keys(parsed.request)).not.toContain("digest");
  });
  for (const field of ["tenant", "role", "isAdmin", "image", "digest", "runtime", "repository", "publication", "subject"]) {
    it(`denies an attempted forged ${field} form field`, () => {
      expect(parseWorkloadCreateForm(goodForm({ [field]: "foreign" })).ok).toBe(false);
    });
  }
  it("rejects empty argv, unsafe numeric fractions, and excessive command count", () => {
    expect(parseWorkloadCreateForm(goodForm({ argv: " \n " })).ok).toBe(false);
    expect(parseWorkloadCreateForm(goodForm({ cpu: "1.5" })).ok).toBe(false);
    expect(parseWorkloadCreateForm(goodForm({ max_seconds: "0" })).ok).toBe(false);
    expect(parseWorkloadCreateForm(goodForm({ argv: Array(22).fill("x").join("\n") })).ok).toBe(false);
  });
});

function harness(options: {
  role?: "viewer" | "operator" | "admin";
  revision?: Record<string, unknown>;
  cpDown?: boolean;
  accept?: boolean;
} = {}) {
  const app = Fastify();
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  const actor: UiAuth = { ...session, user: { ...session.user, role: options.role ?? "operator" } };
  const api: UiApiCall = async (method, url, body) => {
    calls.push({ method, url, body });
    if (options.cpDown) return { status: 503, body: { ok: false, error: { code: "unavailable" } } };
    if (method === "GET") return {
      status: 200, body: { runtime_revision: options.revision ?? ownReady },
    };
    if (method === "POST" && url === ADMIN_JFR_PATH) {
      return options.accept === false
        ? { status: 409, body: { ok: false, error: { code: "conflict" } } }
        : { status: 202, body: { ok: true, result: validAccepted(body ?? {}) } };
    }
    return { status: 500, body: {} };
  };
  const ctx: UiPageContext = {
    app,
    page: (_auth, _title, _active, body) => `<html><main>${body}</main></html>`,
    requireRole: (min) => (_req, reply) => {
      const rank = { viewer: 0, operator: 1, admin: 2 };
      if (rank[actor.user.role] < rank[min]) {
        void reply.status(403).send({ error: { code: "forbidden" } });
        return undefined;
      }
      return actor;
    },
    csrfField: () => `<input type="hidden" name="_csrf" value="${csrf}">`,
    api: () => api,
  };
  workloadCreateUiModule().register(ctx);
  return { app, calls };
}

describe("U03 UiModule route integration — W01 mount seam remains sole production owner", () => {
  it("registered GET links to existing build flow and reads real READY owner", async () => {
    const { app, calls } = harness();
    try {
      const res = await app.inject({ method: "GET", url: WORKLOAD_CREATE_PATH + "?revision_id=" + ownReady.revision_id });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("data-ssr-workload-form");
      expect(res.body).toContain('href="/environments/new"');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("/api/v1/runtime-revisions/" + ownReady.revision_id);
    } finally { await app.close(); }
  });
  it("viewer never gets a submit form even if the Revision is READY", async () => {
    const { app } = harness({ role: "viewer" });
    try {
      const res = await app.inject({ method: "GET", url: WORKLOAD_CREATE_PATH + "?revision_id=" + ownReady.revision_id });
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain("data-ssr-workload-form");
    } finally { await app.close(); }
  });
  it("POST rechecks current READY and sends only C01 body to A01", async () => {
    const { app, calls } = harness();
    try {
      const res = await app.inject({ method: "POST", url: WORKLOAD_CREATE_PATH, payload: goodForm() });
      expect(res.statusCode).toBe(202);
      const post = calls.filter((v) => v.method === "POST");
      expect(post).toHaveLength(1);
      expect(post[0]?.url).toBe(ADMIN_JFR_PATH);
      expect(post[0]?.body?.["idempotency_key"]).toBe("u03-keep-key-1");
      expect(post[0]?.body?.["runtime"]).toBeUndefined();
      expect(res.body).toContain('data-job-state="Queued"');
      expect(res.body).toContain('data-job-terminal="false"');
    } finally { await app.close(); }
  });
  it("POST with stale/unready Revision has zero A01 calls", async () => {
    const { app, calls } = harness({ revision: { ...ownReady, state: "BUILDING" } });
    try {
      const res = await app.inject({ method: "POST", url: WORKLOAD_CREATE_PATH, payload: goodForm() });
      expect(res.statusCode).toBe(404);
      expect(calls.filter((v) => v.method === "POST")).toHaveLength(0);
    } finally { await app.close(); }
  });
  it("CP unavailable is neither accepted nor quietly projected as empty", async () => {
    const { app, calls } = harness({ cpDown: true });
    try {
      const res = await app.inject({ method: "POST", url: WORKLOAD_CREATE_PATH, payload: goodForm() });
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain("data-job-accepted");
      expect(calls.filter((v) => v.method === "POST")).toHaveLength(0);
    } finally { await app.close(); }
  });
  it("A01 conflict shows error and preserves exact retry idempotency key", async () => {
    const { app } = harness({ accept: false });
    try {
      const res = await app.inject({ method: "POST", url: WORKLOAD_CREATE_PATH, payload: goodForm() });
      expect(res.statusCode).toBe(503);
      expect(res.body).toContain('value="u03-keep-key-1"');
      expect(res.body).not.toContain("data-job-accepted");
    } finally { await app.close(); }
  });
});
