/**
 * SEP05 (#732) single-UI cutover: the UX001 server-rendered environment pages
 * were REMOVED. Legacy POST compatibility actions (create/build/lifecycle)
 * live in ./compat-post-routes.ts with unchanged auth/CSRF/tenant authority;
 * the Admin-Web SPA is the only browser presentation. This module is kept as
 * an intentionally empty compatibility surface (re-exported by ../index.ts).
 */
export {};
