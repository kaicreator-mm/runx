/**
 * SEP05 (#732) single-UI cutover: the UX002 server-rendered execution/history
 * pages were REMOVED. The legacy POST /environments/:envId/execute
 * compatibility action lives in ./compat-post-routes.ts; the Admin-Web SPA
 * is the only browser presentation. This module is kept as an intentionally
 * empty compatibility surface (re-exported by ../index.ts).
 */
export {};
