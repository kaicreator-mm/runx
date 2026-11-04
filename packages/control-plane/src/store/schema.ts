/**
 * SQLite DDL for the control-plane store.
 *
 * Conventions: nested records live in JSON columns (SQLite JSON1 functions are
 * used for atomic pool-capacity math); all timestamps are ISO-8601 UTC strings
 * (lexicographically comparable); booleans are 0/1 integers.
 */
/** v0.6 K01: bounded five-lane product projections only.
 * Job/Environment/Lease/RuntimeRevision remain owned by their old tables.
 * Effect operations MUST use the existing owner and verify external outcome;
 * these projections alone confer no execution, provider or mount authority. */
export const V06_PRODUCT_RECORDS_SQL = `
CREATE TABLE IF NOT EXISTS v06_product_records (
  effective_tenant TEXT NOT NULL,
  record_kind      TEXT NOT NULL,
  record_id        TEXT NOT NULL,
  revision         INTEGER NOT NULL DEFAULT 1,
  state            TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  create_request_key TEXT NOT NULL,
  create_input_hash TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (effective_tenant, record_kind, record_id),
  UNIQUE (effective_tenant, record_kind, create_request_key),
  CHECK (length(effective_tenant) > 0),
  CHECK (length(record_id) > 0),
  CHECK (length(create_request_key) > 0),
  CHECK (revision >= 1),
  CHECK (record_kind IN (
    'workspace_binding','network_profile','image_qualification',
    'application_revision','service','exposure','effect_receipt'
  ))
);
CREATE INDEX IF NOT EXISTS idx_v06_product_records_tenant_kind
  ON v06_product_records(effective_tenant, record_kind, updated_at);
`;

/** S1: one-time per-gateway-key CP SSH access grants, never private keys. */
export const V06_SSH_ACCESS_GRANTS_SQL = `
CREATE TABLE IF NOT EXISTS v06_ssh_access_grants (
  grant_id TEXT PRIMARY KEY,
  effective_tenant TEXT NOT NULL,
  deployment_id TEXT NOT NULL,
  gateway_id TEXT NOT NULL,
  client_gateway_key_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('ACTIVE','REVOKED','EXPIRED')),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- One gateway client key cannot authorize two live private targets.
CREATE UNIQUE INDEX IF NOT EXISTS uq_v06_ssh_active_gateway_key
  ON v06_ssh_access_grants(gateway_id, client_gateway_key_fingerprint)
  WHERE state='ACTIVE';
CREATE INDEX IF NOT EXISTS idx_v06_ssh_grants_tenant_state
  ON v06_ssh_access_grants(effective_tenant, state, updated_at);
`;

/** v0.6.3 B02 (#647): terminal woodpecker lease archive (paged audit history)
 * plus the hot-table GC index. Full lease-row copy so retention GC can reclaim
 * the `leases` hot table without losing the audit trail; `agent_name` is the
 * woodpecker side-table value frozen at archive time. */
export const V063_LEASE_TERMINAL_ARCHIVE_SQL = `
CREATE TABLE IF NOT EXISTS lease_terminal_archive (
  lease_id        TEXT PRIMARY KEY,
  tenant          TEXT NOT NULL DEFAULT 'default',
  epoch           INTEGER NOT NULL DEFAULT 1,
  provider        TEXT NOT NULL,
  account         TEXT NOT NULL DEFAULT '',
  resource_class  TEXT NOT NULL DEFAULT 'elastic',
  resource_id     TEXT,
  region          TEXT,
  zone            TEXT,
  isolation       TEXT NOT NULL DEFAULT 'vm',
  enforcement     TEXT NOT NULL DEFAULT 'both',
  billing         TEXT NOT NULL DEFAULT 'spot',
  state           TEXT NOT NULL DEFAULT 'Requested',
  expires_at      TEXT NOT NULL,
  idle_until      TEXT,
  interruptible   INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL,
  ttl_seconds     INTEGER NOT NULL DEFAULT 3600,
  node_image_json TEXT,
  offer_json      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  last_error      TEXT,
  deployment      TEXT NOT NULL DEFAULT '',
  purpose         TEXT NOT NULL DEFAULT 'job',
  cell_id         TEXT,
  cell_config_revision TEXT,
  worker_launch_plan_revision TEXT,
  worker_launch_plan_digest TEXT,
  worker_launch_plan_json TEXT,
  agent_name      TEXT,
  archived_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lease_terminal_archive_cursor
  ON lease_terminal_archive(purpose, created_at, lease_id);
-- GC lookup: retention-eligible terminal rows in the hot table.
CREATE INDEX IF NOT EXISTS idx_leases_terminal_gc
  ON leases(purpose, state, updated_at);
`;

/** v0.6.3 M03 (#657): one CP resource-operation journal for image build
 * create/status/list (and the later journal-driven agent-task kind). Claim is
 * tenant+request_key unique with an immutable canonical input fingerprint;
 * `agent_task` is a reserved kind — the journal records operations only and
 * NEVER controls Cloud acquisition (no lease/allocation authority lives
 * here). The RT003 runtime_build_operations table is intentionally untouched. */
export const V063_RESOURCE_OPERATIONS_SQL = `
CREATE TABLE IF NOT EXISTS resource_operations (
  op_id             TEXT PRIMARY KEY,
  tenant            TEXT NOT NULL,
  request_key       TEXT NOT NULL,
  kind              TEXT NOT NULL,
  input_fingerprint TEXT NOT NULL,
  operation_token   TEXT NOT NULL,
  status            TEXT NOT NULL,
  input_json        TEXT NOT NULL,
  output_json       TEXT,
  error             TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (tenant, request_key),
  CHECK (kind IN ('image_build','agent_task')),
  CHECK (status IN ('PENDING','RUNNING','OUTCOME_UNKNOWN','SUCCEEDED','FAILED'))
);
CREATE INDEX IF NOT EXISTS idx_resource_operations_tenant_created
  ON resource_operations(tenant, created_at, op_id);
CREATE INDEX IF NOT EXISTS idx_resource_operations_kind_status
  ON resource_operations(kind, status);
`;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jobs (
  id              TEXT PRIMARY KEY,
  tenant          TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'Queued',
  attempt         INTEGER NOT NULL DEFAULT 1,
  lease_id        TEXT,
  placement_id    TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  spec_json       TEXT NOT NULL,
  result_json     TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  queued_at       TEXT,
  started_at      TEXT,
  finished_at     TEXT,
  last_error      TEXT,
  not_before      TEXT,
  UNIQUE (tenant, idempotency_key)
);

CREATE TABLE IF NOT EXISTS leases (
  lease_id        TEXT PRIMARY KEY,
  tenant          TEXT NOT NULL DEFAULT 'default',
  epoch           INTEGER NOT NULL DEFAULT 1,
  provider        TEXT NOT NULL,
  account         TEXT NOT NULL DEFAULT '',
  resource_class  TEXT NOT NULL DEFAULT 'elastic',
  resource_id     TEXT,
  region          TEXT,
  zone            TEXT,
  isolation       TEXT NOT NULL DEFAULT 'vm',
  enforcement     TEXT NOT NULL DEFAULT 'both',
  billing         TEXT NOT NULL DEFAULT 'spot',
  state           TEXT NOT NULL DEFAULT 'Requested',
  expires_at      TEXT NOT NULL,
  idle_until      TEXT,
  interruptible   INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL,
  ttl_seconds     INTEGER NOT NULL DEFAULT 3600,
  node_image_json TEXT,
  offer_json      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  last_error      TEXT,
  deployment      TEXT NOT NULL DEFAULT '',
  purpose         TEXT NOT NULL DEFAULT 'job',
  cell_id         TEXT,
  cell_config_revision TEXT,
  worker_launch_plan_revision TEXT,
  worker_launch_plan_digest TEXT,
  worker_launch_plan_json TEXT
);

CREATE TABLE IF NOT EXISTS jobs_logs (
  job_id TEXT NOT NULL,
  seq    INTEGER NOT NULL,
  stream TEXT NOT NULL,
  text   TEXT NOT NULL,
  at     TEXT NOT NULL,
  PRIMARY KEY (job_id, seq)
);

CREATE TABLE IF NOT EXISTS artifacts (
  id           TEXT PRIMARY KEY,
  job_id       TEXT NOT NULL,
  kind         TEXT NOT NULL,
  uri          TEXT NOT NULL,
  size_bytes   INTEGER,
  sha256       TEXT,
  content_type TEXT,
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS evidence (
  decision_id         TEXT PRIMARY KEY,
  job_id              TEXT NOT NULL,
  payload_json        TEXT NOT NULL,
  acquire_result_json TEXT,
  lease_id            TEXT,
  runtime_cache_hit   INTEGER,
  usage_json          TEXT,
  cost_json           TEXT,
  outcome_state       TEXT,
  updated_at          TEXT
);

CREATE TABLE IF NOT EXISTS pool_nodes (
  node_id      TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  agent_id   TEXT PRIMARY KEY,
  lease_id   TEXT,
  epoch      INTEGER NOT NULL DEFAULT 1,
  token_hash TEXT,
  last_seen  TEXT NOT NULL,
  state      TEXT NOT NULL DEFAULT 'booting',
  idle_since TEXT
);

CREATE TABLE IF NOT EXISTS network_usage (
  job_id         TEXT,
  lease_id       TEXT PRIMARY KEY,
  external_bytes INTEGER NOT NULL DEFAULT 0,
  internal_bytes INTEGER NOT NULL DEFAULT 0,
  estimated_cost REAL NOT NULL DEFAULT 0,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS catalog (
  id           TEXT PRIMARY KEY,
  fetched_at   TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assignments (
  lease_id  TEXT NOT NULL,
  job_id    TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (lease_id, job_id)
);

-- ALLOC001: durable ownership/effect truth for long-lived Environment
-- reservations. Generic Job durable truth remains jobs/assignments/leases so
-- the frozen AgentGateway terminal path does not leave a parallel Job record.
CREATE TABLE IF NOT EXISTS allocations (
  allocation_id      TEXT PRIMARY KEY,
  consumer_kind      TEXT NOT NULL,
  consumer_id        TEXT NOT NULL,
  generation         INTEGER NOT NULL,
  owner_id           TEXT NOT NULL,
  acquire_effect_key TEXT NOT NULL,
  input_hash         TEXT NOT NULL,
  resource_kind      TEXT,
  node_id            TEXT,
  cpu                REAL,
  memory_gib         REAL,
  lease_id           TEXT,
  lease_epoch        INTEGER,
  state              TEXT NOT NULL DEFAULT 'intent',
  release_effect_key TEXT,
  release_outcome    TEXT,
  last_error         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  CHECK (consumer_kind = 'environment'),
  CHECK (generation >= 1),
  CHECK (state IN ('intent','live','releasing','released','ambiguous')),
  CHECK (resource_kind IS NULL OR resource_kind IN ('fixed_pool','lease'))
);

-- RT003: durable OCI revision registry. Build operation currentness and READY
-- publication are deliberately separate from legacy NodeImage/config rows.
CREATE TABLE IF NOT EXISTS runtime_build_sources (
  tenant      TEXT NOT NULL,
  source_id   TEXT NOT NULL,
  source_json TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (tenant, source_id)
);

CREATE TABLE IF NOT EXISTS runtime_build_operations (
  operation_id         TEXT PRIMARY KEY,
  tenant               TEXT NOT NULL,
  request_key          TEXT NOT NULL,
  input_hash           TEXT NOT NULL,
  operation_token      TEXT NOT NULL,
  state                TEXT NOT NULL,
  source_id            TEXT NOT NULL,
  request_json         TEXT NOT NULL,
  backend_result_json  TEXT,
  error                TEXT,
  private_evidence_ref TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  UNIQUE (tenant, request_key),
  CHECK (state IN ('REQUESTED','BUILDING','VERIFYING','READY','FAILED','PUBLICATION_AMBIGUOUS'))
);

CREATE TABLE IF NOT EXISTS runtime_revisions (
  revision_id     TEXT PRIMARY KEY,
  tenant          TEXT NOT NULL,
  state           TEXT NOT NULL,
  source_kind     TEXT NOT NULL,
  source_id       TEXT,
  build_id        TEXT,
  prebuilt_index  TEXT,
  repository      TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  platform        TEXT NOT NULL,
  record_json     TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  CHECK (state = 'READY'),
  CHECK (source_kind IN ('dockerfile','prebuilt'))
);

CREATE TABLE IF NOT EXISTS runtime_consumer_references (
  tenant        TEXT NOT NULL,
  revision_id   TEXT NOT NULL,
  consumer_kind TEXT NOT NULL,
  consumer_id   TEXT NOT NULL,
  certainty     TEXT NOT NULL DEFAULT 'retained',
  created_at    TEXT NOT NULL,
  PRIMARY KEY (tenant, revision_id, consumer_kind, consumer_id),
  CHECK (consumer_kind IN ('job','environment')),
  CHECK (certainty IN ('retained','uncertain'))
);

-- K01 (#274): additive one-owner successor Job<->Revision binding (L2 §8 A03).
-- One row per admitted successor Job, keyed by unique (tenant,job_id) AND
-- unique (tenant,idempotency_key), with FK to the authoritative Job and
-- Revision rows. The fingerprint is the canonical accepted-intent digest the
-- store recomputes from the persisted JobSpec and Revision — a caller-supplied
-- fingerprint is never authority. Legacy raw-Job history (no row here) is
-- never silently bound.
CREATE TABLE IF NOT EXISTS job_revision_bindings (
  tenant          TEXT NOT NULL,
  job_id          TEXT NOT NULL,
  revision_id     TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  fingerprint     TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (tenant, job_id),
  UNIQUE (tenant, idempotency_key),
  FOREIGN KEY (job_id) REFERENCES jobs(id),
  FOREIGN KEY (revision_id) REFERENCES runtime_revisions(revision_id)
);

-- ENV002: durable Environment authority.
CREATE TABLE IF NOT EXISTS environments (
  env_id                     TEXT PRIMARY KEY,
  tenant                     TEXT NOT NULL,
  revision_id                TEXT NOT NULL,
  workspace_contract_json    TEXT NOT NULL,
  compute_json               TEXT NOT NULL,
  network_json               TEXT NOT NULL,
  state                      TEXT NOT NULL,
  generation                 INTEGER NOT NULL,
  state_version              INTEGER NOT NULL,
  current_owner_id           TEXT,
  current_checkpoint_id      TEXT,
  next_checkpoint_revision   INTEGER NOT NULL DEFAULT 1,
  active_operation_id        TEXT,
  deleted_at                 TEXT,
  purge_status               TEXT NOT NULL DEFAULT 'NONE',
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL,
  CHECK (generation >= 1),
  CHECK (state_version >= 0),
  CHECK (next_checkpoint_revision >= 1),
  CHECK (state IN ('CREATING','READY','SAVING','RELEASING','RESUMING','DELETING','RELEASED','DELETED')),
  CHECK (purge_status IN ('NONE','PENDING','DEFERRED'))
);

CREATE TABLE IF NOT EXISTS environment_runtime_owners (
  owner_id              TEXT PRIMARY KEY,
  env_id                TEXT NOT NULL,
  generation            INTEGER NOT NULL,
  allocation_json       TEXT NOT NULL,
  node_id               TEXT NOT NULL,
  agent_incarnation_id  TEXT NOT NULL,
  materialization_id    TEXT NOT NULL,
  actual_digest         TEXT NOT NULL,
  workspace_instance    TEXT NOT NULL,
  capability_id         TEXT NOT NULL,
  enforcer_id           TEXT,
  ended_at              TEXT,
  created_at            TEXT NOT NULL,
  FOREIGN KEY (env_id) REFERENCES environments(env_id),
  CHECK (generation >= 1)
);

CREATE TABLE IF NOT EXISTS environment_operations (
  op_id                  TEXT PRIMARY KEY,
  operation_token        TEXT NOT NULL UNIQUE,
  env_id                 TEXT NOT NULL,
  expected_generation    INTEGER NOT NULL,
  expected_state_version INTEGER NOT NULL,
  kind                   TEXT NOT NULL,
  idempotency_key        TEXT NOT NULL,
  input_hash             TEXT NOT NULL,
  phase                  TEXT NOT NULL,
  pinned_owner_id        TEXT,
  pinned_checkpoint_id   TEXT,
  effect_ids_json        TEXT NOT NULL DEFAULT '[]',
  result_json            TEXT,
  error                  TEXT,
  requires_verification  INTEGER NOT NULL DEFAULT 0,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  FOREIGN KEY (env_id) REFERENCES environments(env_id),
  UNIQUE (env_id, idempotency_key),
  CHECK (expected_generation >= 1),
  CHECK (expected_state_version >= 0),
  CHECK (kind IN ('CREATE','EXECUTE','SAVE','RELEASE','RESUME','DELETE')),
  CHECK (phase IN ('ADMITTED','RUNNING','COMPLETED','FAILED')),
  CHECK (requires_verification IN (0,1))
);

CREATE TABLE IF NOT EXISTS environment_executions (
  execution_id         TEXT PRIMARY KEY,
  env_id               TEXT NOT NULL,
  owner_id             TEXT NOT NULL,
  generation           INTEGER NOT NULL,
  agent_incarnation_id TEXT NOT NULL,
  op_id                TEXT NOT NULL,
  spec_json             TEXT NOT NULL,
  status                TEXT NOT NULL,
  gate_id               TEXT,
  stdout_ref            TEXT,
  stderr_ref            TEXT,
  result_json           TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  FOREIGN KEY (env_id) REFERENCES environments(env_id),
  CHECK (generation >= 1),
  CHECK (status IN ('ACCEPTED','STARTED','TERMINAL','AMBIGUOUS'))
);

-- CHK002: immutable published checkpoint metadata. Object bytes are outside
-- SQLite; this row exists only after fenced Tx2 publication.
CREATE TABLE IF NOT EXISTS checkpoints (
  checkpoint_id        TEXT PRIMARY KEY,
  tenant               TEXT NOT NULL,
  env_id               TEXT NOT NULL,
  checkpoint_revision  INTEGER NOT NULL,
  descriptor_json      TEXT NOT NULL,
  op_id                 TEXT NOT NULL UNIQUE,
  owner_id              TEXT NOT NULL,
  generation            INTEGER NOT NULL,
  committed_at          TEXT NOT NULL,
  FOREIGN KEY (env_id) REFERENCES environments(env_id),
  CHECK (checkpoint_revision >= 1),
  CHECK (generation >= 1),
  UNIQUE (env_id, checkpoint_revision)
);

-- Woodpecker agent-lease extras (§14, §21 M7): lease = woodpecker AGENT, not
-- a workflow. Links the lease to its pool launcher job / node and keeps the
-- bootstrap spec (per-lease agent token — task-scoped credential, §16.3/P9).
CREATE TABLE IF NOT EXISTS woodpecker_leases (
  lease_id       TEXT PRIMARY KEY,
  agent_name     TEXT NOT NULL,
  job_id         TEXT,
  node_id        TEXT,
  cpu            REAL NOT NULL,
  memory_gib     REAL NOT NULL,
  bootstrap_json TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

-- D002 (#35): durable NodeImage registry. node_image_registry_state is the
-- one-time initialization marker — an intentionally empty registry is still
-- initialized durable authority, so config can never re-seed it later.
CREATE TABLE IF NOT EXISTS node_image_revisions (
  revision_id  TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS node_image_registry_state (
  singleton          INTEGER PRIMARY KEY CHECK(singleton = 1),
  active_revision_id TEXT,
  initialized_at     TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

-- D001 (#34): durable break-glass SSH ownership. One row per break-glass
-- operation lifecycle; allocation_id/public_ip are nullable until the provider
-- resource is observed (write-ahead intent first, observation second). state
-- 'released' is the ONLY terminal state — 'error' stays nonterminal so close
-- and reconcile remain retryable.
CREATE TABLE IF NOT EXISTS breakglass_ssh (
  operation_id     TEXT PRIMARY KEY,
  deployment       TEXT NOT NULL,
  provider         TEXT NOT NULL,
  region           TEXT NOT NULL,
  lease_id         TEXT NOT NULL,
  instance_id      TEXT NOT NULL,
  ssh_port         INTEGER NOT NULL,
  source_cidr      TEXT NOT NULL,
  provider_identity TEXT,
  allocation_id    TEXT,
  public_ip        TEXT,
  ownership_source TEXT NOT NULL DEFAULT 'ecf_allocated',
  state            TEXT NOT NULL DEFAULT 'requested',
  last_error       TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

-- N002 F1: durable per-job network enforcement bindings (N001 §4), tied to
-- lease/assignment lifecycle — NOT a parallel ad-hoc state store. The row is
-- written ahead of assignment delivery (status 'installing') with the exact
-- policy_revision the agent's deterministic compiler must reproduce; the
-- worker half drives installing→ready (Running status: admission passed) and
-- every terminal path ends stale (released after job/lease turnover) or
-- failed. Identity is the execution tuple; at most ONE live gate per job is
-- enforced by the partial unique index (a second live row for the same job
-- fails closed even for writers bypassing the transition guard).
CREATE TABLE IF NOT EXISTS enforcement_bindings (
  job_id           TEXT NOT NULL,
  lease_id         TEXT NOT NULL,
  epoch            INTEGER NOT NULL,
  policy_revision  TEXT NOT NULL,
  enforcer_id      TEXT NOT NULL,
  enforcer_revision TEXT NOT NULL,
  netns_name       TEXT NOT NULL,
  veth_host        TEXT NOT NULL,
  veth_job         TEXT NOT NULL,
  job_addr_cidr    TEXT NOT NULL,
  job_gateway      TEXT NOT NULL,
  status           TEXT NOT NULL,
  last_reason      TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (job_id, lease_id, epoch)
);

-- Lifecycle-Convergence #8 (#230): durable placement-rejection records for
-- Environment acquisitions. The INT001 R3 CREATE stranding was undiagnosable
-- because ALLOC001's rejection evidence (SharedPlacementEvidence.rejections)
-- lived only in the acquire response; these rows make every rejected/pending
-- placement durably observable per environment (append-only diagnostics; the
-- allocation row's last_error carries the same outcome where a row exists).
CREATE TABLE IF NOT EXISTS environment_placement_rejections (
  record_id       TEXT PRIMARY KEY,
  env_id          TEXT NOT NULL,
  op_id           TEXT,
  allocation_id   TEXT,
  status          TEXT NOT NULL,
  reason          TEXT NOT NULL,
  rejections_json TEXT NOT NULL DEFAULT '[]',
  created_at      TEXT NOT NULL,
  CHECK (status IN ('rejected','pending'))
);
CREATE INDEX IF NOT EXISTS idx_placement_rejections_env
  ON environment_placement_rejections(env_id, created_at);

CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state);
CREATE INDEX IF NOT EXISTS idx_jobs_lease ON jobs(lease_id);
CREATE INDEX IF NOT EXISTS idx_leases_state ON leases(state);
CREATE INDEX IF NOT EXISTS idx_leases_purpose_key ON leases(purpose, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_agents_lease ON agents(lease_id);
CREATE INDEX IF NOT EXISTS idx_evidence_job ON evidence(job_id);
CREATE INDEX IF NOT EXISTS idx_logs_job_seq ON jobs_logs(job_id, seq);
CREATE INDEX IF NOT EXISTS idx_artifacts_job ON artifacts(job_id);
-- K1: same immutable acquire effect converges; a second live allocation for the
-- same Environment generation fails at the database authority, not by timing.
CREATE UNIQUE INDEX IF NOT EXISTS idx_allocations_effect
  ON allocations(consumer_kind, consumer_id, generation, acquire_effect_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_allocations_live_consumer
  ON allocations(consumer_kind, consumer_id, generation)
  WHERE state IN ('intent','live','releasing','ambiguous');
CREATE INDEX IF NOT EXISTS idx_allocations_lease ON allocations(lease_id);
-- RT003-K3: database authority for request-key idempotency/current input.
CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_build_operation_request
  ON runtime_build_operations(tenant, request_key);
CREATE INDEX IF NOT EXISTS idx_runtime_build_operation_state
  ON runtime_build_operations(state);
CREATE INDEX IF NOT EXISTS idx_runtime_revision_tenant_created
  ON runtime_revisions(tenant, created_at, revision_id);
-- CQ04: nonunique source-of-truth JSON expression index, all tenants/states.
-- Keep the three expressions byte-consistent with SqliteStore.findOciRevisions.
CREATE INDEX IF NOT EXISTS idx_runtime_revision_oci_record_identity
  ON runtime_revisions(
    json_extract(record_json, '$.source_kind'),
    json_extract(record_json, '$.repository'),
    json_extract(record_json, '$.manifest_digest')
  );
CREATE INDEX IF NOT EXISTS idx_runtime_consumer_revision
  ON runtime_consumer_references(tenant, revision_id);
-- K01: revision-scoped binding lookups (retention/release oracles, diagnostics).
CREATE INDEX IF NOT EXISTS idx_job_revision_bindings_revision
  ON job_revision_bindings(tenant, revision_id);
-- ENV002: database authority for one live owner / one active operation / one
-- live execution per Environment (a second live row fails closed even for
-- writers bypassing the Store transaction guards).
CREATE UNIQUE INDEX IF NOT EXISTS idx_environment_live_owner
  ON environment_runtime_owners(env_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_environment_active_op
  ON environment_operations(env_id) WHERE phase IN ('ADMITTED','RUNNING');
CREATE UNIQUE INDEX IF NOT EXISTS idx_environment_live_execution
  ON environment_executions(env_id) WHERE status IN ('ACCEPTED','STARTED');
CREATE INDEX IF NOT EXISTS idx_environment_tenant_state ON environments(tenant, state);
CREATE INDEX IF NOT EXISTS idx_environment_revision ON environments(revision_id);
CREATE INDEX IF NOT EXISTS idx_environment_op_history ON environment_operations(env_id, created_at, op_id);
CREATE INDEX IF NOT EXISTS idx_environment_exec_history ON environment_executions(env_id, created_at, execution_id);
CREATE INDEX IF NOT EXISTS idx_checkpoints_env_revision ON checkpoints(env_id, checkpoint_revision);
CREATE INDEX IF NOT EXISTS idx_checkpoints_tenant_env ON checkpoints(tenant, env_id, checkpoint_revision);
CREATE INDEX IF NOT EXISTS idx_breakglass_target ON breakglass_ssh(deployment, provider, lease_id, instance_id);
CREATE INDEX IF NOT EXISTS idx_breakglass_state ON breakglass_ssh(state);
-- D001 review P1-06: at most ONE nonterminal (live) break-glass operation per
-- target, enforced by the database itself — a second live insert for the same
-- target fails with a unique-constraint error even for writers that bypass
-- claimBreakGlassOperation. Partial index: released rows are exempt.
CREATE UNIQUE INDEX IF NOT EXISTS idx_breakglass_live_target
  ON breakglass_ssh(deployment, provider, lease_id, instance_id)
  WHERE state != 'released';
-- N002 F1: at most ONE live enforcement gate per job (see table comment).
CREATE UNIQUE INDEX IF NOT EXISTS idx_enforcement_live_job
  ON enforcement_bindings(job_id)
  WHERE status IN ('installing', 'ready');
CREATE INDEX IF NOT EXISTS idx_enforcement_lease ON enforcement_bindings(lease_id);

-- T-002 (#170): shared reusable-artifact reuse catalog (L2 §§3.1/9.3). One row
-- per typed reusable-artifact identity: the T-001 fingerprint (sha256 over the
-- canonical identity JSON, which binds ecosystem/object kind, source
-- authority, integrity evidence, sharing scope and tenant binding) is the row
-- key, and canonical_json equality fails closed on fingerprint collisions.
-- This table is acceleration metadata only: loss/corruption degrades to a
-- bounded miss, durable Product tables above are never touched by catalog
-- operations, and only VERIFIED rows with a confirmed body reference ever
-- reach AVAILABLE. ABSENT (no row) is a lookup miss, never a reconstruction.
CREATE TABLE IF NOT EXISTS reuse_catalog (
  fingerprint       TEXT PRIMARY KEY,
  canonical_json    TEXT NOT NULL,
  ecosystem         TEXT NOT NULL,
  object_kind       TEXT NOT NULL,
  sharing_scope     TEXT NOT NULL,
  tenant_id         TEXT,
  authority_id      TEXT NOT NULL,
  size_bytes        INTEGER,
  state             TEXT NOT NULL DEFAULT 'FETCHING',
  verified          INTEGER NOT NULL DEFAULT 0,
  verification_json TEXT,
  admission_json    TEXT,
  body_ref          TEXT,
  publication_epoch INTEGER NOT NULL DEFAULT 1,
  staging_token     TEXT,
  rejection_code    TEXT,
  reason            TEXT,
  evicted_bytes     INTEGER,
  eviction_reason   TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  available_at      TEXT,
  CHECK (sharing_scope IN ('shared_public','tenant_private','local_ephemeral')),
  CHECK (verified IN (0,1)),
  CHECK (state IN ('FETCHING','STAGING','VERIFIED','AVAILABLE','REJECTED','QUARANTINED','EVICTING','EVICTED'))
);

-- T-002 (#170): publication attempts, one row per (fingerprint, epoch). The
-- epoch + staging token fence means a racing publisher for a live identity
-- fails closed, a replay cannot fork a lifecycle, and re-admission after
-- eviction always opens a fresh monotonic epoch.
CREATE TABLE IF NOT EXISTS reuse_catalog_publications (
  fingerprint       TEXT NOT NULL,
  publication_epoch INTEGER NOT NULL,
  staging_token     TEXT NOT NULL,
  outcome           TEXT NOT NULL DEFAULT 'open',
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (fingerprint, publication_epoch),
  CHECK (outcome IN ('open','published','rejected','quarantined','evicted'))
);

CREATE INDEX IF NOT EXISTS idx_reuse_catalog_state ON reuse_catalog(state);
CREATE INDEX IF NOT EXISTS idx_reuse_catalog_scope ON reuse_catalog(sharing_scope, tenant_id);
${V06_PRODUCT_RECORDS_SQL}
${V06_SSH_ACCESS_GRANTS_SQL}
${V063_LEASE_TERMINAL_ARCHIVE_SQL}
${V063_RESOURCE_OPERATIONS_SQL}
`;

export const TABLES = [
  "jobs",
  "leases",
  "jobs_logs",
  "artifacts",
  "evidence",
  "pool_nodes",
  "agents",
  "network_usage",
  "catalog",
  "assignments",
  "allocations",
  "runtime_build_sources",
  "runtime_build_operations",
  "runtime_revisions",
  "runtime_consumer_references",
  "job_revision_bindings",
  "environments",
  "environment_runtime_owners",
  "environment_operations",
  "environment_executions",
  "woodpecker_leases",
  "node_image_revisions",
  "node_image_registry_state",
  "breakglass_ssh",
  "enforcement_bindings",
  "environment_placement_rejections",
  "reuse_catalog",
  "reuse_catalog_publications",
  "v06_product_records",
  "v06_ssh_access_grants",
  "lease_terminal_archive",
  "resource_operations",
] as const;
