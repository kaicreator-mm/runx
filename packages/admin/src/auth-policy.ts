/**
 * T09 (#612) — THE single owner of admin authentication, session resolution,
 * role ranking, CSRF enforcement and the deployment-effective tenant pin.
 *
 * Every route (legacy or registrar-based) resolves principals, checks roles,
 * verifies session CSRF and derives the tenant filter through THIS module's
 * closures — no registrar may re-implement any of these decisions. The
 * policy semantics are byte-for-byte the pre-split ones, including:
 *
 * - T01 (#604) F-A01: legacy token rows with unknown roles fail closed at
 *   the trust boundary (authenticate as nobody, never reach authorization);
 *   the same vocabulary check guards the rank comparison.
 * - S01 (#275): every principal — session or Bearer, ANY role — is pinned to
 *   its own stored tenant (deployment-effective tenant; admin does not
 *   widen tenant reach at the admin plane).
 * - CSRF: session-authenticated POSTs must carry the per-session token;
 *   Bearer-authenticated requests skip it (no cookie to abuse).
 * - Unauthenticated GET page requests redirect to /login?next=…; everything
 *   else gets the typed 401 JSON envelope.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { layout, esc, escAttr } from "./pages.ts";
import { AdminStore, InvalidAdminRoleError, isAdminRole } from "./users.ts";
import type { AdminRole } from "./users.ts";
import type { AuthCtx } from "./server-context.ts";

export type { AuthCtx };

const ROLE_RANK: Record<AdminRole, number> = { viewer: 0, operator: 1, admin: 2 };

/** operator-or-above predicate used by view-level action visibility. */
export function canOperate(auth: AuthCtx): boolean {
  return ROLE_RANK[auth.user.role] >= ROLE_RANK.operator;
}

export function parseCookies(req: FastifyRequest): Record<string, string> {
  const header = req.headers.cookie ?? "";
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export interface AdminAuthPolicy {
  /** Resolve the request principal from a Bearer token or the session cookie. */
  authFrom(req: FastifyRequest): AuthCtx | undefined;
  /** Trust boundary: authentication → role → CSRF. Sends the denial itself. */
  requireRole(min: AdminRole): (req: FastifyRequest, reply: FastifyReply) => AuthCtx | undefined;
  /** JSON API authorization: same identity, role and CSRF, never HTML/redirect. */
  requireJsonRole(min: AdminRole): (req: FastifyRequest, reply: FastifyReply) => AuthCtx | undefined;
  /** S01 deployment-effective tenant pin (single statement, no widening). */
  tenantFilter(auth: AuthCtx): string;
  /** Typed 403 SSR page for underprivileged principals. */
  page403(auth: AuthCtx): string;
  /** Hidden CSRF form field bound to the session token. */
  csrfField(auth: AuthCtx): string;
  /** Audit trail writer (actor = current principal), success paths only. */
  audit(auth: AuthCtx, action: string, target: string, detail?: string): void;
}

export function createAdminAuthPolicy(store: AdminStore): AdminAuthPolicy {
  function authFrom(req: FastifyRequest): AuthCtx | undefined {
    const bearer = /^Bearer\s+(.+)$/.exec(req.headers.authorization ?? "");
    if (bearer) {
      let owner: { role: AdminRole; tenant: string; name: string } | undefined;
      try {
        owner = store.resolveApiToken(bearer[1] as string);
      } catch (err) {
        // T01 (#604) F-A01: a legacy token row with an unknown role fails
        // closed at the trust boundary — it authenticates as nobody (401),
        // it never reaches authorization with an invalid role.
        if (err instanceof InvalidAdminRoleError) return undefined;
        throw err;
      }
      if (owner) {
        return {
          user: { id: -1, username: `token:${owner.name}`, role: owner.role, tenant: owner.tenant, created_at: "", disabled: false },
          csrf: "",
          via: "token",
        };
      }
      return undefined;
    }
    const token = parseCookies(req)["ecf_session"];
    if (!token) return undefined;
    const session = store.getSession(token);
    if (!session) return undefined;
    return { user: session.user, csrf: session.csrf, via: "session" };
  }

  function requireRole(min: AdminRole) {
    return (req: FastifyRequest, reply: FastifyReply): AuthCtx | undefined => {
      const auth = authFrom(req);
      if (!auth) {
        if (req.method === "GET" && !req.url.startsWith("/api/")) {
          void reply.redirect(`/login?next=${encodeURIComponent(req.url)}`);
        } else {
          void reply.status(401).send({ error: { code: "unauthorized", message: "login required" } });
        }
        return undefined;
      }
      // T01 (#604) F-A01: a principal whose role is outside the ADMIN_ROLES
      // vocabulary is refused here too — unknown roles can never satisfy (or
      // bypass) the rank comparison.
      if (!isAdminRole(auth.user.role) || ROLE_RANK[auth.user.role] < ROLE_RANK[min]) {
        void reply.status(403).type("text/html").send(page403(auth));
        return undefined;
      }
      // CSRF: session-authenticated state changes must carry the per-session token
      if (auth.via === "session" && req.method === "POST") {
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (body["_csrf"] !== auth.csrf) {
          void reply.status(403).send({ error: { code: "forbidden", message: "bad csrf token" } });
          return undefined;
        }
      }
      return auth;
    };
  }

  function requireJsonRole(min: AdminRole) {
    return (req: FastifyRequest, reply: FastifyReply): AuthCtx | undefined => {
      const auth = authFrom(req);
      if (!auth) {
        void reply.status(401).send({ ok: false, error: { code: "unauthorized" } });
        return undefined;
      }
      if (!isAdminRole(auth.user.role) || ROLE_RANK[auth.user.role] < ROLE_RANK[min]) {
        void reply.status(403).send({ ok: false, error: { code: "forbidden" } });
        return undefined;
      }
      if (auth.via === "session" && req.method !== "GET" && req.method !== "HEAD") {
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (body["_csrf"] !== auth.csrf) {
          void reply.status(403).send({ ok: false, error: { code: "csrf_forbidden" } });
          return undefined;
        }
      }
      return auth;
    };
  }

  // S01 (#275): the pin applies to EVERY role — admin no longer widens tenant
  // reach at the admin plane (deployment-effective principal).
  function tenantFilter(auth: AuthCtx): string {
    return auth.user.tenant;
  }

  function page403(auth: AuthCtx): string {
    return layout({ title: "Forbidden", user: auth.user }, `<h1>403 — 权限不足</h1><p class="muted">当前角色 <code class="k">${esc(auth.user.role)}</code> 无权执行此操作。</p>`);
  }

  const csrfField = (auth: AuthCtx) => `<input type="hidden" name="_csrf" value="${escAttr(auth.csrf)}">`;

  /** 审计埋点：记录操作者为当前登录用户，只在路由成功路径调用。 */
  const audit = (auth: AuthCtx, action: string, target: string, detail = ""): void => {
    store.addAudit(auth.user.username, action, target, detail);
  };

  return { authFrom, requireRole, requireJsonRole, tenantFilter, page403, csrfField, audit };
}
