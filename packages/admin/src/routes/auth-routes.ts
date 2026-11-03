/**
 * T09 (#612) — auth routes (login/logout), extracted verbatim from server.ts.
 *
 * The T01 (#604) login corrections stay owned by this single registrar:
 * the bounded LoginGuard (async hashing cap + bounded wait queue + per-client
 * + per-IP failure backoff), the enumeration-safe identical failure page and
 * the strict local-only `next` redirect validator. No other route may repeat
 * or bypass these policies.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { escAttr, layout } from "../pages.ts";
import { AdminStore } from "../users.ts";
import type { AdminUser } from "../users.ts";
import { LoginGuard, LoginQueueSaturatedError } from "../login-guard.ts";
import { parseCookies } from "../auth-policy.ts";

export interface AuthRoutesContext {
  store: AdminStore;
  /** Whether `ensureBootstrapAdmin` created the initial admin for this DB. */
  bootstrapCreated: boolean;
  /** SEP02-03-BASE (#759): successor JSON auth boundary opt-in (see AdminServerConfigSchema). */
  enableAdminWebJsonRoutes: boolean;
}

/** T01 (#604) F-A02: only local absolute paths are a valid redirect target. */
export function safeLocalNextPath(next: unknown): string {
  if (typeof next !== "string" || next.length === 0 || next.length > 2048) return "/";
  if (!next.startsWith("/") || next.startsWith("//")) return "/";
  if (next.includes("\\") || /[\x00-\x1f\x7f]/.test(next)) return "/";
  // Re-validate the fully percent-decoded form: browsers navigate to the
  // decoded target, so encoded external/bypass forms must be caught here.
  let current = next;
  for (let round = 0; current.includes("%") && round < 3; round += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return "/";
    }
    if (decoded === current) break;
    current = decoded;
  }
  if (!current.startsWith("/") || current.startsWith("//") || current.includes("\\") || /[\x00-\x1f\x7f]/.test(current)) return "/";
  return next;
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AuthRoutesContext): void {
  const { store } = ctx;
  // The bootstrap hint disappears forever after the first successful login.
  let showBootstrapHint = ctx.bootstrapCreated;

  // T01 (#604) F-A04: bounded login-abuse guard (async hashing cap + bounded
  // wait queue + per-client+username failure backoff + bounded per-IP spray
  // backoff). One guard per server instance.
  const loginGuard = new LoginGuard();

  /** Identical failure page for bad credentials, backoff refusal and queue
   * saturation — never reveals WHICH condition applied (no enumeration). */
  const loginFailurePage = () =>
    layout(
      { title: "登录失败" },
      `<div class="flash err">用户名或密码错误（或账号已禁用）。</div><p><a href="/login">返回登录</a></p>`,
    );

  app.get("/login", async (req, reply) => {
    const next = (req.query as Record<string, string>).next ?? "/";
    return reply.type("text/html").send(
      layout(
        { title: "登录" },
        `<h1>ECF Admin 登录</h1>
      ${showBootstrapHint ? `<div class="flash ok">首次启动：已通过 <code class="k">ECF_ADMIN_BOOTSTRAP_PASSWORD</code> 创建管理员账号 <code class="k">admin</code>，请用你设置的该密码登录（建议登录后在 /account 修改）。</div>` : ""}
      <form method="post" action="/login" style="max-width:340px">
        <input type="hidden" name="next" value="${escAttr(next)}">
        <div class="form-row"><input name="username" placeholder="用户名" autofocus required style="width:100%"></div>
        <div class="form-row"><input name="password" type="password" placeholder="密码" required style="width:100%"></div>
        <div class="form-row"><button type="submit" style="width:100%">登录</button></div>
      </form>`,
      ),
    );
  });

  /** One LoginGuard and one authentication routine for both old and JSON clients. */
  async function authenticateAttempt(ip: string, username: string, password: string): Promise<AdminUser | undefined> {
    if (!loginGuard.isAllowed(ip, username)) return undefined;
    let user: AdminUser | undefined;
    try {
      user = await loginGuard.runBounded(() => store.authenticateAsync(username, password));
    } catch (err) {
      if (err instanceof LoginQueueSaturatedError) return undefined;
      throw err;
    }
    if (user) loginGuard.recordSuccess(ip, username);
    else loginGuard.recordFailure(ip, username);
    return user;
  }

  const sessionCookie = (req: FastifyRequest, token: string): string =>
    `ecf_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax;${req.protocol === "https" ? " Secure;" : ""} Max-Age=${8 * 3600}`;

  app.post("/login", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string>;
    const user = await authenticateAttempt(req.ip ?? "", body.username ?? "", body.password ?? "");
    if (!user) return reply.status(401).type("text/html").send(loginFailurePage());
    const session = store.createSession(user.id);
    showBootstrapHint = false;
    void reply.header("set-cookie", sessionCookie(req, session.token));
    return reply.redirect(safeLocalNextPath(body.next));
  });

  // SEP02-03-BASE (#759) reconciliation: the successor JSON auth boundary is
  // registered only behind the same explicit opt-in as the other Admin-Web
  // JSON routes; the default composition keeps the frozen legacy inventory
  // byte-identical.
  if (ctx.enableAdminWebJsonRoutes) {
    /**
     * Admin-Web JSON login: exactly the same bounded hash, failed-attempt backoff
     * and session creation as the old HTML login. Never returns credentials.
     * Same-origin proxy must preserve Host and Origin.
     */
    app.post("/api/v2/admin/login", async (req, reply) => {
      void reply.header("cache-control", "no-store");
      const origin = req.headers.origin;
      // Browser JSON login is same-origin only. A missing Origin is not
      // treated as permission to create a session cross-site.
      let parsedOrigin: URL | undefined;
      try { if (typeof origin === "string") parsedOrigin = new URL(origin); } catch { /* fail closed below */ }
      let expectedOrigin: string | undefined;
      try {
        if (typeof req.headers.host === "string" && req.headers.host.length > 0) {
          expectedOrigin = new URL(`${req.protocol}://${req.headers.host}`).origin;
        }
      } catch { /* malformed Host fails closed below */ }
      if (!parsedOrigin || !expectedOrigin || parsedOrigin.origin !== expectedOrigin) {
        return reply.status(403).send({ ok: false, error: { code: "origin_forbidden" } });
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const username = typeof body.username === "string" ? body.username : "";
      const password = typeof body.password === "string" ? body.password : "";
      // Login is authenticated by the same bounded LoginGuard, never by
      // browser-provided role, tenant, user ID or a self-declared session.
      if (Object.keys(body).some(k => k !== "username" && k !== "password") ||
          username.length > 128 || password.length > 1024) {
        return reply.status(400).send({ ok: false, error: { code: "invalid_request" } });
      }
      const user = await authenticateAttempt(req.ip ?? "", username, password);
      if (!user) {
        return reply.status(401).send({ ok: false, error: { code: "invalid_credentials" } });
      }
      const session = store.createSession(user.id);
      showBootstrapHint = false;
      void reply.header("set-cookie", sessionCookie(req, session.token));
      return reply.send({ ok: true });
    });

    app.post("/api/v2/admin/logout", async (req, reply) => {
      void reply.header("cache-control", "no-store");
      const token = parseCookies(req)["ecf_session"];
      const session = token ? store.getSession(token) : undefined;
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (!session || body["_csrf"] !== session.csrf) {
        return reply.status(403).send({ ok: false, error: { code: "csrf_forbidden" } });
      }
      store.deleteSession(token!);
      void reply.header("set-cookie", "ecf_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
      return reply.send({ ok: true });
    });
  }

  app.post("/logout", async (req, reply) => {
    const token = parseCookies(req)["ecf_session"];
    if (token) store.deleteSession(token);
    void reply.header("set-cookie", "ecf_session=; Path=/; HttpOnly; Max-Age=0");
    return reply.redirect("/login");
  });
}
