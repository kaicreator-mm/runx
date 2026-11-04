/**
 * Explicit one-to-one disposition map for the frozen 98-route Admin oracle.
 * This file is intentionally declarative: it does not register or mutate routes.
 */
export type LegacyRouteDispositionKind =
  | "NEW_UI_SCREEN"
  | "PRESERVED_PUBLIC_JSON_API"
  | "COMPATIBILITY_API_WITH_SUNSET"
  | "OWNER_APPROVED_RETIREMENT";

export interface LegacyRouteDispositionEntry {
  disposition: LegacyRouteDispositionKind;
  target: string | null;
  sunset?: string;
  ownerRecord?: string;
}

const COMPATIBILITY_SUNSET =
  "RETIRE_ONLY_AFTER_SUCCESSOR_JSON_PARITY_CLIENT_MIGRATION_AND_EXPLICIT_OWNER_REVIEW";

const ui = (target: string): LegacyRouteDispositionEntry => ({
  disposition: "NEW_UI_SCREEN", target,
});
const preserved = (target: string): LegacyRouteDispositionEntry => ({
  disposition: "PRESERVED_PUBLIC_JSON_API", target,
});
const compatibility = (target: string): LegacyRouteDispositionEntry => ({
  disposition: "COMPATIBILITY_API_WITH_SUNSET", target, sunset: COMPATIBILITY_SUNSET,
});

export const LEGACY_ROUTE_DISPOSITIONS = {
  "GET /": ui("/"),
  "GET /account": ui("/account"),
  "GET /api/v1/builds/:operationId": preserved("/api/v1/builds/:operationId"),
  "GET /api/v1/console/observations": preserved("/api/v1/console/observations"),
  "GET /api/v1/environments": preserved("/api/v1/environments"),
  "GET /api/v1/environments/:envId": preserved("/api/v1/environments/:envId"),
  "GET /api/v1/environments/:envId/checkpoint": preserved("/api/v1/environments/:envId/checkpoint"),
  "GET /api/v1/environments/:envId/checkpoint/artifact": preserved("/api/v1/environments/:envId/checkpoint/artifact"),
  "GET /api/v1/environments/:envId/executions": preserved("/api/v1/environments/:envId/executions"),
  "GET /api/v1/environments/:envId/executions/:executionId": preserved("/api/v1/environments/:envId/executions/:executionId"),
  "GET /api/v1/environments/:envId/executions/:executionId/logs": preserved("/api/v1/environments/:envId/executions/:executionId/logs"),
  "GET /api/v1/environments/:envId/operations/:opId": preserved("/api/v1/environments/:envId/operations/:opId"),
  "GET /api/v1/me": preserved("/api/v1/me"),
  "GET /api/v1/runtime-revisions/:revisionId": preserved("/api/v1/runtime-revisions/:revisionId"),
  "GET /api/v1/runtime-revisions/:revisionId/evidence": preserved("/api/v1/runtime-revisions/:revisionId/evidence"),
  "GET /api/v1/summary": preserved("/api/v1/summary"),
  "GET /audit": ui("/audit"),
  "GET /environments": ui("/environments"),
  "GET /environments/:envId": ui("/environments?id=:envId"),
  "GET /environments/:envId/executions": ui("/executions?id=:envId"),
  "GET /environments/:envId/executions/:executionId": ui("/executions?id=:envId&execution=:executionId"),
  "GET /environments/builds/:operationId": ui("/environments?build=:operationId"),
  "GET /environments/new": ui("/environments"),
  "GET /executions": ui("/executions"),
  "GET /images": ui("/images"),
  "GET /images/:id": ui("/images?revision=:id"),
  "GET /instances/:id": ui("/resources?instance=:id"),
  "GET /jobs": ui("/jobs"),
  "GET /jobs/:id": ui("/jobs?id=:id"),
  "GET /jobs/new": ui("/jobs/new"),
  "GET /leases": ui("/resources"),
  "GET /login": ui("/"),
  "GET /market": ui("/integrations?panel=market"),
  "GET /network": ui("/resources"),
  "GET /nodes": ui("/resources"),
  "GET /pool": ui("/pool"),
  "GET /reports": ui("/integrations"),
  "GET /reports/:file": ui("/integrations?report=:file"),
  "GET /search": ui("/search"),
  "GET /selftest": ui("/integrations?panel=selftest"),
  "GET /settings": ui("/settings"),
  "GET /storage": ui("/resources"),
  "GET /tokens": ui("/tokens"),
  "GET /topo": ui("/resources"),
  "GET /users": ui("/users"),
  "GET /v06": ui("/capabilities"),
  "GET /woodpecker": ui("/integrations"),
  "GET /workloads/new": ui("/jobs/new"),
  "POST /account/password": compatibility("/account/password"),
  "POST /api/v1/builds": preserved("/api/v1/builds"),
  "POST /api/v1/builds/context": preserved("/api/v1/builds/context"),
  "POST /api/v1/environments": preserved("/api/v1/environments"),
  "POST /api/v1/environments/:envId/delete": preserved("/api/v1/environments/:envId/delete"),
  "POST /api/v1/environments/:envId/execute": preserved("/api/v1/environments/:envId/execute"),
  "POST /api/v1/environments/:envId/release": preserved("/api/v1/environments/:envId/release"),
  "POST /api/v1/environments/:envId/resume": preserved("/api/v1/environments/:envId/resume"),
  "POST /api/v1/environments/:envId/save": preserved("/api/v1/environments/:envId/save"),
  "POST /api/v1/jobs/from-revision": preserved("/api/v1/jobs/from-revision"),
  "POST /environments": compatibility("/environments"),
  "POST /environments/:envId/delete": compatibility("/environments/:envId/delete"),
  "POST /environments/:envId/execute": compatibility("/environments/:envId/execute"),
  "POST /environments/:envId/release": compatibility("/environments/:envId/release"),
  "POST /environments/:envId/resume": compatibility("/environments/:envId/resume"),
  "POST /environments/:envId/save": compatibility("/environments/:envId/save"),
  "POST /environments/new": compatibility("/environments/new"),
  "POST /images/bake-full": compatibility("/images/bake-full"),
  "POST /images/build": compatibility("/images/build"),
  "POST /images/register": compatibility("/images/register"),
  "POST /jobs": compatibility("/jobs"),
  "POST /jobs/:id/cancel": compatibility("/jobs/:id/cancel"),
  "POST /leases/:id/release": compatibility("/leases/:id/release"),
  "POST /leases/:id/ssh-close": compatibility("/leases/:id/ssh-close"),
  "POST /leases/:id/ssh-open": compatibility("/leases/:id/ssh-open"),
  "POST /leases/:id/webssh": compatibility("/leases/:id/webssh"),
  "POST /leases/:id/webssh-close": compatibility("/leases/:id/webssh-close"),
  "POST /login": compatibility("/login"),
  "POST /logout": compatibility("/logout"),
  "POST /market/poller/now": compatibility("/market/poller/now"),
  "POST /market/poller/preview": compatibility("/market/poller/preview"),
  "POST /market/poller/start": compatibility("/market/poller/start"),
  "POST /market/poller/stop": compatibility("/market/poller/stop"),
  "POST /nodes/:id/stop": compatibility("/nodes/:id/stop"),
  "POST /nodes/start": compatibility("/nodes/start"),
  "POST /pool/register": compatibility("/pool/register"),
  "POST /selftest": compatibility("/selftest"),
  "POST /settings/defaults": compatibility("/settings/defaults"),
  "POST /settings/keys/add": compatibility("/settings/keys/add"),
  "POST /settings/keys/default": compatibility("/settings/keys/default"),
  "POST /settings/keys/delete": compatibility("/settings/keys/delete"),
  "POST /tokens": compatibility("/tokens"),
  "POST /tokens/:id/revoke": compatibility("/tokens/:id/revoke"),
  "POST /users": compatibility("/users"),
  "POST /users/:name/:action": compatibility("/users/:name/:action"),
  "POST /users/:name/password": compatibility("/users/:name/password"),
  "POST /woodpecker/scaler/start": compatibility("/woodpecker/scaler/start"),
  "POST /woodpecker/scaler/stop": compatibility("/woodpecker/scaler/stop"),
  "POST /woodpecker/settings": compatibility("/woodpecker/settings"),
  "POST /workloads/new": compatibility("/workloads/new"),
} as const satisfies Record<string, LegacyRouteDispositionEntry>;
