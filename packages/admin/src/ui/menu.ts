/**
 * Shared UI router/menu registration seam — S4 SECOND holder (UX001, #129).
 *
 * The admin server renders every page inline inside createAdminServer and the
 * nav is a shared static layer (pages.ts NAV_GROUPS + the runtime extraNav
 * array). Before UX001 there was no registration surface: each page family
 * hand-registered its routes inside createAdminServer. This module is the ONE
 * seam later UI packs register through: a pack ships a UiModule (nav entries
 * + route registration) and createAdminServer mounts it with exactly one
 * createUiRouter().use(...) call — never a NAV_GROUPS row edit, never a
 * second registration region (W2-R1 line 22: UX002, the S4 third holder,
 * registers after UX001 through this seam).
 *
 * Boundary (binding Q1-A, UX001-MN-no-domain-import): UiPageContext.api is
 * the ONLY data path — it calls the real API002 route stack through
 * app.inject with the page request's session forwarded. UI code never
 * imports the control plane, CpClient, stores or domain services.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AdminRole, AdminUser } from "../users.ts";

/** Admin roles (mirrors users.ts ADMIN_ROLES; structural compatibility). */
export type UiRole = AdminRole;

/** Session principal the UI renders from (structural match of the server AuthCtx). */
export interface UiAuth {
  user: AdminUser;
  csrf: string;
  via: "session" | "token";
}

/** One API002 response as observed by a UI page (HTTP status + parsed JSON body). */
export interface UiApiResponse<T = unknown> {
  status: number;
  body: T;
}

/** Typed application error body ({ ok: false, error: { code, message, ... } }). */
export interface UiTypedError {
  code: string;
  message: string;
  retryable?: boolean;
}

export type UiApiCall = (
  method: "GET" | "POST",
  url: string,
  body?: Record<string, unknown>,
) => Promise<UiApiResponse>;

/** Per-request API factory: closes over the page request (forwarded session
 *  headers) and its authenticated principal. */
export type UiApiFactory = (auth: UiAuth, req: FastifyRequest) => UiApiCall;

export interface UiPageContext {
  app: FastifyInstance;
  page: (auth: UiAuth, title: string, active: string, body: string, refresh?: boolean) => string;
  requireRole: (min: UiRole) => (req: FastifyRequest, reply: FastifyReply) => UiAuth | undefined;
  csrfField: (auth: UiAuth) => string;
  api: UiApiFactory;
}

export interface UiModule {
  id: string;
  /**
   * Nav entries rendered through the EXISTING extraNav plumbing (appended
   * after the runtime entries, on every page — never a NAV_GROUPS row edit in
   * the shared pages.ts layer; the nav renders identically on legacy pages).
   */
  nav?: { href: string; label: string; key: string }[];
  register(ctx: UiPageContext): void;
}

export interface UiRouter {
  use(module: UiModule): void;
  navLinks(): { href: string; label: string; key: string }[];
  registerAll(ctx: UiPageContext): void;
}

/**
 * Instance-scoped router (no module-global mutable state): createAdminServer
 * builds one, mounts its modules, appends the collected nav entries and
 * registers the routes — in that order.
 */
export function createUiRouter(): UiRouter {
  const modules: UiModule[] = [];
  return {
    use(module) {
      modules.push(module);
    },
    navLinks: () => modules.flatMap((module) => module.nav ?? []),
    registerAll(ctx) {
      for (const module of modules) module.register(ctx);
    },
  };
}

/** Extract the typed application error from an API002 failure body, if any. */
export function uiTypedError(response: UiApiResponse): UiTypedError | undefined {
  const error = (response.body as { error?: { code?: unknown; message?: unknown; retryable?: unknown } } | null | undefined)
    ?.error;
  if (error == null || typeof error !== "object") return undefined;
  const code = typeof error.code === "string" ? error.code : "unavailable";
  const message = typeof error.message === "string" ? error.message : "request could not be completed";
  return { code, message, retryable: error.retryable === true };
}
