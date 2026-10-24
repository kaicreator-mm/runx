/**
 * T09 (#612) — X01 v0.6 truthful projection page mount, extracted verbatim
 * from server.ts. Registration stays conditional on the composition-owned
 * `runtime.v06Projection` capability; auth comes exclusively from the
 * injected policy closures.
 */
import type { FastifyInstance } from "fastify";
import { renderV06ProductBody, V06_NAV_KEY, V06_PAGE_TITLE } from "../v06-product-page.ts";
import type { AdminRouteRegistrar } from "../server-context.ts";

export const registerV06Route: AdminRouteRegistrar = (app, ctx) => {
  const { runtime, requireRole, page } = ctx;
  if (!runtime.v06Projection) return;
  app.get("/v06", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    return reply.type("text/html").send(
      page(auth, V06_PAGE_TITLE, V06_NAV_KEY, renderV06ProductBody(runtime.v06Projection!())),
    );
  });
};
