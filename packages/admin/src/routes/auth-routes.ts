/**
 * T09 (#612) — auth routes (login/logout), extracted verbatim from server.ts.
 *
 * The T01 (#604) login corrections stay owned by this single registrar:
 * the bounded LoginGuard (async hashing cap + bounded wait queue + per-client
 * + per-IP failure backoff), the enumeration-safe identical failure page and
 * the strict local-only `next` redirect validator. No other route may repeat
 * or bypass these policies.
 */
import type { FastifyInstance } from "fastify";
import { escAttr, layout } from "../pages.ts";
import { AdminStore } from "../users.ts";
import type { AdminUser } from "../users.ts";
import { LoginGuard, LoginQueueSaturatedError } from "../login-guard.ts";
import { parseCookies } from "../auth-policy.ts";

export interface AuthRoutesContext {
  store: AdminStore;
  /** Whether `ensureBootstrapAdmin` created the initial admin for this DB. */
  bootstrapCreated: boolean;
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

  app.post("/login", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string>;
    const username = body.username ?? "";
    // F-A04: the backoff key is (client, username) — one client cannot lock
    // out another client's valid login — plus a per-IP spray bound. During
    // backoff the request is refused with the SAME failure page as bad
    // credentials (no user-enumeration shortcut) and zero hash work.
    const clientId = req.ip ?? "";
    if (!loginGuard.isAllowed(clientId, username)) {
      return reply.status(401).type("text/html").send(loginFailurePage());
    }
    // F-A04: async scrypt verification under a bounded in-flight cap and a
    // bounded wait queue — no unbounded synchronous or queued hashing work
    // on the event loop. Queue saturation keeps the same 401 shape and is
    // NOT a credential failure (no backoff is recorded for it).
    let user: AdminUser | undefined;
    try {
      user = await loginGuard.runBounded(() => store.authenticateAsync(username, body.password ?? ""));
    } catch (err) {
      if (err instanceof LoginQueueSaturatedError) {
        return reply.status(401).type("text/html").send(loginFailurePage());
      }
      throw err;
    }
    if (!user) {
      loginGuard.recordFailure(clientId, username);
      return reply.status(401).type("text/html").send(loginFailurePage());
    }
    loginGuard.recordSuccess(clientId, username);
    const session = store.createSession(user.id);
    showBootstrapHint = false; // never show the bootstrap password again
    void reply.header("set-cookie", `ecf_session=${encodeURIComponent(session.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${8 * 3600}`);
    const next = safeLocalNextPath(body.next);
    return reply.redirect(next);
  });

  app.post("/logout", async (req, reply) => {
    const token = parseCookies(req)["ecf_session"];
    if (token) store.deleteSession(token);
    void reply.header("set-cookie", "ecf_session=; Path=/; HttpOnly; Max-Age=0");
    return reply.redirect("/login");
  });
}
